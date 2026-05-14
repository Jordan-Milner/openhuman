//! OpenAI-compatible chat provider — the `llm_backend = "custom_openai"`
//! path.
//!
//! Speaks the OpenAI `/v1/chat/completions` wire protocol against any
//! user-supplied OpenAI-compatible server: OMLX (Apple MLX), llama.cpp's
//! `--server`, vLLM, LM Studio, etc. The user configures the base URL
//! and model name in `config.toml` (`memory_tree.custom_openai_*`) or via
//! `OPENHUMAN_MEMORY_TREE_CUSTOM_OPENAI_{BASE_URL,MODEL,API_KEY}` env vars.
//!
//! Wire shape mirrors the existing vision path in
//! [`crate::openhuman::local_ai::service::vision_embed`] — both use the
//! same OpenAI-compatible chat-completions surface, just with text-only
//! content parts here instead of mixed text + `image_url` parts. The
//! provider asks for JSON output (`response_format: { type: "json_object" }`)
//! when [`ChatProvider::chat_for_json`] is invoked and omits the field for
//! [`ChatProvider::chat_for_text`]. Servers that don't recognise
//! `response_format` typically ignore it — the field is best-effort.

use std::time::Duration;

use anyhow::{anyhow, Context, Result};
use async_trait::async_trait;
use reqwest::Client;
use serde::Deserialize;

use super::{ChatPrompt, ChatProvider};

/// OpenAI-compatible chat provider. One instance per (base_url, model)
/// pair; cheap to clone because the inner [`reqwest::Client`] is `Arc`-ed.
pub struct OpenAiCompatChatProvider {
    /// Trimmed base URL with any trailing slash removed. Empty when the
    /// caller passed `None` — [`chat_for_json`] surfaces the misconfig.
    base_url: String,
    /// Model identifier sent verbatim as the request's `model` field.
    model: String,
    /// Optional bearer token. Empty string means "send no Authorization
    /// header" (most local servers don't require auth).
    api_key: String,
    http: Client,
    /// Cached display name `"custom_openai:<model>"` for logs.
    display: String,
}

impl OpenAiCompatChatProvider {
    /// Build the provider. `base_url` and `model` may be `None` —
    /// `chat_for_json` returns an error in that case so the caller's
    /// soft-fallback engages. `timeout` is applied as the TCP connect
    /// timeout; no body-read timeout because remote inference servers
    /// can take minutes per call under model warm-up.
    pub fn new(
        base_url: Option<String>,
        model: Option<String>,
        api_key: Option<String>,
        timeout: Duration,
    ) -> Result<Self> {
        let http = Client::builder()
            .connect_timeout(timeout)
            .build()
            .context("build openai-compat http client")?;
        let base_url = base_url
            .unwrap_or_default()
            .trim()
            .trim_end_matches('/')
            .to_string();
        let model = model.unwrap_or_default().trim().to_string();
        let api_key = api_key.unwrap_or_default().trim().to_string();
        let display = format!(
            "custom_openai:{}",
            if model.is_empty() { "<unset>" } else { &model }
        );
        Ok(Self {
            base_url,
            model,
            api_key,
            http,
            display,
        })
    }

    /// Run one chat completion. `json_mode = true` adds the OpenAI
    /// `response_format` envelope so compliant servers constrain the output
    /// to a JSON object. Unknown servers ignore the field — callers still
    /// need to be tolerant of fenced/preamble responses.
    async fn run_chat(&self, prompt: &ChatPrompt, json_mode: bool) -> Result<String> {
        if self.base_url.is_empty() || self.model.is_empty() {
            return Err(anyhow!(
                "[memory_tree::chat::openai_compat] custom_openai endpoint or model not \
                 configured (base_url_set={}, model_set={}); set \
                 memory_tree.custom_openai_base_url / _model in config or switch \
                 memory_tree.llm_backend",
                !self.base_url.is_empty(),
                !self.model.is_empty()
            ));
        }

        let url = format!("{}/chat/completions", self.base_url);
        let mut body = serde_json::json!({
            "model": self.model,
            "stream": false,
            "temperature": prompt.temperature,
            "messages": [
                { "role": "system", "content": prompt.system },
                { "role": "user", "content": prompt.user },
            ],
        });
        if json_mode {
            body["response_format"] = serde_json::json!({ "type": "json_object" });
        }

        log::debug!(
            "[memory_tree::chat::openai_compat] POST {url} kind={} model={} \
             sys_chars={} user_chars={} json_mode={}",
            prompt.kind,
            self.model,
            prompt.system.len(),
            prompt.user.len(),
            json_mode,
        );

        let mut req = self.http.post(&url).json(&body);
        if !self.api_key.is_empty() {
            req = req.bearer_auth(&self.api_key);
        }

        let resp = req
            .send()
            .await
            .with_context(|| format!("custom_openai POST {url}"))?;
        let status = resp.status();
        if !status.is_success() {
            let snippet = resp.text().await.unwrap_or_default();
            return Err(anyhow!(
                "custom_openai non-success status {status}: {}",
                truncate_for_log(&snippet, 200)
            ));
        }

        let envelope: ChatCompletion = resp
            .json()
            .await
            .context("decode custom_openai chat-completions envelope")?;
        let content = envelope
            .choices
            .into_iter()
            .next()
            .and_then(|c| c.message.content)
            .unwrap_or_default();
        log::debug!(
            "[memory_tree::chat::openai_compat] response chars={} kind={}",
            content.len(),
            prompt.kind
        );
        Ok(content)
    }
}

#[async_trait]
impl ChatProvider for OpenAiCompatChatProvider {
    fn name(&self) -> &str {
        &self.display
    }

    async fn chat_for_json(&self, prompt: &ChatPrompt) -> Result<String> {
        self.run_chat(prompt, true).await
    }

    async fn chat_for_text(&self, prompt: &ChatPrompt) -> Result<String> {
        self.run_chat(prompt, false).await
    }
}

#[derive(Debug, Deserialize)]
struct ChatCompletion {
    #[serde(default)]
    choices: Vec<ChatChoice>,
}

#[derive(Debug, Deserialize)]
struct ChatChoice {
    message: ChatChoiceMessage,
}

#[derive(Debug, Deserialize)]
struct ChatChoiceMessage {
    #[serde(default)]
    content: Option<String>,
}

fn truncate_for_log(s: &str, max_chars: usize) -> String {
    if s.chars().count() <= max_chars {
        return s.to_string();
    }
    let truncated: String = s.chars().take(max_chars).collect();
    format!("{truncated}…")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn name_reflects_model_and_unset_state() {
        let p = OpenAiCompatChatProvider::new(
            Some("http://127.0.0.1:8000/v1".into()),
            Some("gemma-3-4b-it".into()),
            None,
            Duration::from_secs(2),
        )
        .unwrap();
        assert_eq!(p.name(), "custom_openai:gemma-3-4b-it");

        let empty =
            OpenAiCompatChatProvider::new(None, None, None, Duration::from_secs(2)).unwrap();
        assert_eq!(empty.name(), "custom_openai:<unset>");
    }

    #[test]
    fn base_url_trailing_slash_is_normalized() {
        let p = OpenAiCompatChatProvider::new(
            Some("http://127.0.0.1:8000/v1/".into()),
            Some("m".into()),
            None,
            Duration::from_secs(2),
        )
        .unwrap();
        assert_eq!(p.base_url, "http://127.0.0.1:8000/v1");
    }

    #[tokio::test]
    async fn chat_returns_error_when_unconfigured() {
        let p = OpenAiCompatChatProvider::new(None, None, None, Duration::from_secs(2)).unwrap();
        let prompt = ChatPrompt {
            system: "s".into(),
            user: "u".into(),
            temperature: 0.0,
            kind: "test",
        };
        let err = p.chat_for_json(&prompt).await.unwrap_err().to_string();
        assert!(err.contains("not configured"), "got: {err}");
    }
}
