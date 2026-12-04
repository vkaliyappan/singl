//! Sign-in requests from inside a turn. When a tool needs a login the user
//! has not done (an MCP server that wants OAuth, a Windchill environment with
//! no or an expired SSO session), the call pauses and the chat shows a card
//! with a Sign in button, like an approval card. The window performs the
//! sign-in itself (it already has the buttons for it) and answers with
//! `assistant_sign_in_reply`; the tool then retries its call.

use std::sync::OnceLock;
use std::time::Duration;

use serde::Serialize;

use super::Assistant;
use super::bridge::Pending;
use super::events::AssistantEvent;

/// Long enough to finish an SSO login with MFA.
const SIGN_IN_TIMEOUT: Duration = Duration::from_secs(600);

/// What needs signing in to; the card picks its button from `kind`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SignInTarget {
  /// `"mcp"` (OAuth for an HTTP MCP server; `id` is its name) or
  /// `"windchill"` (SSO for a Windchill environment; `id` is its id).
  pub kind: String,
  pub id: String,
  /// Shown on the card, e.g. "Windchill mig".
  pub label: String,
  /// Why the sign-in is needed.
  pub message: String,
}

fn pending() -> &'static Pending<bool> {
  static PENDING: OnceLock<Pending<bool>> = OnceLock::new();
  PENDING.get_or_init(Pending::default)
}

impl Assistant {
  /// Answers a `signInRequest` event: `ok` once signed in, false when the user cancels.
  pub fn sign_in_reply(&self, request_id: &str, ok: bool) -> bool {
    let resolved = pending().resolve(request_id, ok);
    if resolved {
      self.emit(AssistantEvent::SignInResolved { request_id: request_id.into(), ok });
    }
    resolved
  }

  /// Shows the sign-in card in `chat_id`'s chat and waits. True once the user
  /// signed in; false when they cancel, the turn stops, it times out, or no
  /// window is open to show the card.
  pub async fn request_sign_in(&self, chat_id: Option<String>, target: SignInTarget) -> bool {
    if !self.has_ui() {
      return false;
    }
    let (request_id, rx) = pending().open();
    self.emit(AssistantEvent::SignInRequest { request_id: request_id.clone(), chat_id: chat_id.clone(), target });
    let cancel = chat_id.as_deref().and_then(|c| self.turn_cancel(c));
    let wait = async {
      match cancel {
        Some(token) => tokio::select! {
          r = rx => r.ok(),
          () = token.cancelled() => None,
        },
        None => rx.await.ok(),
      }
    };
    match tokio::time::timeout(SIGN_IN_TIMEOUT, wait).await.ok().flatten() {
      Some(ok) => ok,
      None => {
        pending().forget(&request_id);
        self.emit(AssistantEvent::SignInResolved { request_id, ok: false });
        false
      }
    }
  }
}

// ---- MCP servers that need OAuth -----------------------------------------------

/// `<server>__sign_in`: offered for each HTTP MCP server that turned the
/// assistant away for want of a sign-in, so the model can ask for it.
pub const MCP_SIGN_IN_SUFFIX: &str = "__sign_in";

/// Whether an MCP error means "sign in first" (HTTP 401 / bad or missing token).
pub fn is_auth_error(message: &str) -> bool {
  let m = message.to_lowercase();
  m.contains("401") || m.contains("unauthorized") || m.contains("invalid_token") || m.contains("bearer token")
}

impl Assistant {
  /// HTTP MCP servers that answered "unauthorized", by name.
  pub(crate) async fn mcp_servers_needing_sign_in(&self, servers: &[super::settings::McpServerConfig]) -> Vec<String> {
    self
      .mcp_clients
      .status(servers)
      .await
      .into_iter()
      .filter(|s| s.enabled && s.http && s.state == "error" && s.error.as_deref().is_some_and(is_auth_error))
      .map(|s| s.name)
      .collect()
  }

  /// One `<server>__sign_in` tool per server waiting for a sign-in.
  pub(crate) async fn mcp_sign_in_specs(&self, servers: &[super::settings::McpServerConfig]) -> Vec<super::tools::ToolSpec> {
    self
      .mcp_servers_needing_sign_in(servers)
      .await
      .into_iter()
      .map(|name| super::tools::ToolSpec {
        name: format!("{name}{MCP_SIGN_IN_SUFFIX}"),
        description: format!(
          "The MCP server \"{name}\" needs the user to sign in before its tools can be used. Call this to show \
           the user a Sign in button; it returns once they signed in, listing the server's tools (call them with tools_call)."
        ),
        input_schema: super::tools::schema(serde_json::json!({}), &[]),
        risk: super::tools::Risk::Read,
        external_only: false,
      })
      .collect()
  }

  /// Shows the sign-in card for MCP server `server`; true once signed in.
  pub(crate) async fn mcp_ask_sign_in(&self, server: &str, chat_id: Option<String>, why: &str) -> bool {
    self
      .request_sign_in(
        chat_id,
        SignInTarget { kind: "mcp".into(), id: server.into(), label: format!("MCP server {server}"), message: why.into() },
      )
      .await
  }
}
