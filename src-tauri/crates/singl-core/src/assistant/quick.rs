//! One-shot questions outside any chat: a system prompt and a prompt in, the
//! default model's text out. No tools, no history, nothing stored. Used by
//! small helpers such as the Windchill workbench's "Ask AI" query box.

use tokio_util::sync::CancellationToken;

use super::Assistant;
use super::providers::{self, ApiRequest, CliRequest};
use super::types::{Block, Message, Role};
use crate::{CoreError, Result};

const QUICK_MAX_TOKENS: u32 = 4_000;
/// The pseudo chat a CLI's MCP token is scoped to.
const QUICK_CHAT: &str = "quick-ask";

impl Assistant {
  /// Asks the default provider and model (Settings → AI) once and returns its text.
  pub async fn quick_text(&self, system: &str, prompt: &str) -> Result<String> {
    let settings = self.settings().await?;
    let provider = settings.default_provider.clone();
    let model = settings.default_model.trim().to_string();
    let cancel = CancellationToken::new();
    let quiet = |_: &str| {};

    let text = if providers::is_api(&provider) {
      let api_key = if provider == "anthropic" { settings.anthropic_key() } else { settings.openrouter_key() };
      if api_key.is_empty() {
        return Err(CoreError::Invalid(format!("Add a {} key in Settings → AI.", providers::title(&provider))));
      }
      let model = match (provider.as_str(), model.as_str()) {
        ("anthropic", "") => super::runner::DEFAULT_ANTHROPIC_MODEL.to_string(),
        ("openrouter", "") => return Err(CoreError::Invalid("Pick a default OpenRouter model in Settings → AI.".into())),
        (_, m) => m.to_string(),
      };
      let request = ApiRequest {
        api_key,
        model,
        system: system.to_string(),
        messages: vec![Message::new(Role::User, vec![Block::Text { text: prompt.to_string() }])],
        tools: Vec::new(),
        max_tokens: QUICK_MAX_TOKENS,
        effort: String::new(),
      };
      let reply = match provider.as_str() {
        "anthropic" => providers::anthropic::complete(&request, &quiet, &quiet, &cancel).await?,
        _ => providers::openrouter::complete(&request, &quiet, &quiet, &cancel).await?,
      };
      Message::new(Role::Assistant, reply.blocks).text()
    } else {
      // CLIs always get an MCP server; when the app's is off, one that is not there.
      let token = self.turn_token(QUICK_CHAT);
      let mcp_url = self.mcp_endpoint().map(|e| e.url).unwrap_or_else(|| "http://127.0.0.1:9/mcp".into());
      let request = CliRequest {
        provider: provider.clone(),
        model,
        system: system.to_string(),
        prompt: prompt.to_string(),
        resume: None,
        mcp_url,
        mcp_token: token.clone(),
        tool_timeout_secs: settings.tool_timeout().as_secs(),
        cwd: crate::agents::agent_root(self.workspace_root().as_deref()),
        effort: String::new(),
        read_only: false,
        foreign_mcp: Vec::new(),
        images: Vec::new(),
        sub_agents: None,
        agents_file: None,
        local_tools: false,
      };
      let reply = providers::cli::run(&self.procs, request, &quiet, &quiet, &quiet, None, None, &cancel).await;
      self.drop_turn_token(&token);
      reply?.text
    };
    let text = text.trim().to_string();
    if text.is_empty() {
      return Err(CoreError::Invalid("The model returned nothing.".into()));
    }
    Ok(text)
  }
}
