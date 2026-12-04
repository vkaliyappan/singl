//! Assistant tools: Windchill REST. The same tools as the `wc-mcp` server
//! (singl-core `wc::tools`), run inside the app. When a call meets a missing
//! or expired Windchill login, the chat shows a Sign in card; once the user has
//! signed in, the call is made again.
//!
//! Calls that change data go through the assistant's own approval card, so the
//! tools' `confirm` argument is set here rather than asked of the model.

use std::path::PathBuf;
use std::sync::Arc;

use serde_json::Value;

use super::{CallMeta, Risk, Tool, tool};
use crate::assistant::Assistant;
use crate::assistant::sign_in::SignInTarget;
use crate::wc::tools::{self as wct, login_needed};
use crate::wc::Wc;
use crate::{CoreError, Result};

/// Tools that only read; the rest may change data and go through approval.
const READS: &[&str] = &[
  "wc_list_environments",
  "wc_session_status",
  "wc_list_domains",
  "wc_list_services",
  "wc_describe_service",
  "wc_list_collections",
  "wc_get_request",
  "wc_history",
  "wc_history_get",
];

/// Risk of a `wc_call`: reads for GET/HEAD, writes otherwise.
pub fn call_risk(args: &Value) -> Risk {
  let method = args.get("method").and_then(Value::as_str).unwrap_or("GET");
  if crate::wc::client::is_write(method) { Risk::Write } else { Risk::Read }
}

/// Appended to the environment list so the model asks for a sign-in instead
/// of sending the user to another page.
const SIGN_IN_HINT: &str = " If an environment is not logged in, call wc_sign_in (it shows the user a Sign in button in this chat and returns once they are signed in), or simply call the tool you need: it asks for the sign-in itself. Never tell the user to go log in elsewhere.";

pub fn tools() -> Vec<Tool> {
  let mut list: Vec<Tool> = wct::tool_list()
    .into_iter()
    .filter_map(|spec| {
      let name = spec.get("name")?.as_str()?.to_string();
      let description = spec.get("description")?.as_str()?.to_string();
      let mut schema = spec.get("inputSchema")?.clone();
      // Approval replaces `confirm` here.
      if let Some(props) = schema.get_mut("properties").and_then(Value::as_object_mut) {
        props.remove("confirm");
      }
      let description = if name == "wc_list_environments" || name == "wc_session_status" {
        format!("{description}{SIGN_IN_HINT}")
      } else {
        description
      };
      let risk = if READS.contains(&name.as_str()) { Risk::Read } else { Risk::Write };
      let tool_name = name.clone();
      Some(tool(&name, &description, schema, risk, move |a, args, meta| {
        let name = tool_name.clone();
        async move { run(a, &name, args, meta).await }
      }))
    })
    .collect();
  list.push(tool(
    "wc_sign_in",
    "Sign the user in to a Windchill environment: shows a Sign in button in this chat (it opens Windchill's SSO page in a browser window) and returns once they are signed in. Use it when the user asks to log in, or when an environment is not logged in. Already logged in: returns at once.",
    super::schema(
      serde_json::json!({ "env": { "type": "string", "description": "Windchill environment name. Optional when only one is enabled." } }),
      &[],
    ),
    Risk::Read,
    |a, args, meta| async move { sign_in(a, args, meta).await },
  ));
  list
}

async fn sign_in(a: Arc<Assistant>, args: Value, meta: CallMeta) -> Result<String> {
  let wc = wc_of(&a).await?;
  let env = wct::env(&wc, &args).await?;
  let st = crate::wc::session::check(&wc, &env.id).await;
  if matches!(&st, Ok(s) if s.valid == Some(true)) {
    return Ok(format!("Already logged in to Windchill {}.", env.name));
  }
  let target = SignInTarget {
    kind: "windchill".into(),
    id: env.id.clone(),
    label: format!("Windchill {}", env.name),
    message: format!("Sign in to Windchill {} so the assistant can call its REST services.", env.name),
  };
  if a.request_sign_in(meta.chat_id.clone(), target).await {
    Ok(format!("Signed in to Windchill {}. The wc_* tools can be used now.", env.name))
  } else {
    Err(CoreError::Invalid(format!("The user did not sign in to Windchill {}.", env.name)))
  }
}

/// The database and data folder the Windchill code works on.
async fn wc_of(a: &Arc<Assistant>) -> Result<Wc> {
  let data_dir: PathBuf = crate::uitest::runner::host()
    .map(|(dir, _)| dir)
    .ok_or_else(|| CoreError::Invalid("Windchill tools need the singl window to be running.".into()))?;
  Ok(Wc::new(a.pool().await, data_dir))
}

async fn run(a: Arc<Assistant>, name: &str, mut args: Value, meta: CallMeta) -> Result<String> {
  let wc = wc_of(&a).await?;
  if let Some(o) = args.as_object_mut() {
    o.insert("confirm".into(), Value::Bool(true));
  }
  match wct::call(&wc, name, &args, "assistant").await {
    Err(e) if login_needed(&e.to_string()) => {
      let env = wct::env(&wc, &args).await?;
      let signed_in = a
        .request_sign_in(
          meta.chat_id.clone(),
          SignInTarget {
            kind: "windchill".into(),
            id: env.id.clone(),
            label: format!("Windchill {}", env.name),
            message: if e.to_string().contains("expired") {
              format!("Your Windchill session for {} has expired.", env.name)
            } else {
              format!("You are not logged in to Windchill {}.", env.name)
            },
          },
        )
        .await;
      if !signed_in {
        return Err(CoreError::Invalid(format!("{e} The user did not sign in, so {name} could not run.")));
      }
      wct::call(&wc, name, &args, "assistant").await
    }
    other => other,
  }
}
