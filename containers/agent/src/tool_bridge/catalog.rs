//! The Worker-ordered tool definitions, model exposure, and descriptor lookup.

use std::collections::HashSet;
use std::env;
use std::sync::Arc;

use takos_agent_engine::tools::executor::ToolExecutionKind;

use crate::control_rpc::ToolDefinition;

const OPENAI_MAX_TOOL_DEFINITIONS: usize = 128;
const TOOLBOX_TOOL_NAME: &str = "toolbox";
const CORE_DIRECT_TOOL_NAMES: [&str; 10] = [
    TOOLBOX_TOOL_NAME,
    "web_fetch",
    "chat_attachment_read",
    "create_artifact",
    "remember",
    "recall",
    "set_reminder",
    "spawn_agent",
    "wait_agent",
    "store_search",
];

#[derive(Clone)]
pub(super) struct RemoteToolCatalog {
    ordered: Arc<Vec<ToolDefinition>>,
}

impl RemoteToolCatalog {
    pub(super) fn new(ordered: Vec<ToolDefinition>) -> Self {
        Self {
            ordered: Arc::new(ordered),
        }
    }

    pub(super) fn raw_snapshot(&self) -> Vec<ToolDefinition> {
        self.ordered.as_slice().to_vec()
    }

    pub(super) fn tools_for_model(&self) -> (usize, Vec<ToolDefinition>) {
        (self.ordered.len(), self.select_model_tools())
    }

    fn first_by_name(&self, name: &str) -> Option<&ToolDefinition> {
        self.ordered.iter().find(|tool| tool.name == name)
    }

    pub(super) fn execution_kind(&self, name: &str) -> ToolExecutionKind {
        self.first_by_name(name)
            .filter(|tool| {
                tool.side_effects == Some(false) && tool.risk_level.as_deref() != Some("high")
            })
            .map_or(ToolExecutionKind::SideEffecting, |_| {
                ToolExecutionKind::ReadOnly
            })
    }

    pub(super) fn recovery_is_idempotent(&self, name: &str) -> bool {
        self.execution_kind(name) == ToolExecutionKind::ReadOnly
            || self
                .first_by_name(name)
                .is_some_and(|tool| tool.side_effects == Some(true) && tool.durable_idempotency)
    }

    fn select_model_tools(&self) -> Vec<ToolDefinition> {
        let mut selected = Vec::new();
        let mut seen = HashSet::new();

        // Selective exposure depends on toolbox being callable. During a partial
        // rollout or a control-plane regression where toolbox is absent, expose
        // the bounded full catalog so installed MCP tools do not become
        // unreachable merely because the router is missing.
        if !self
            .ordered
            .iter()
            .any(|tool| tool.name == TOOLBOX_TOOL_NAME)
        {
            for tool in self.ordered.iter() {
                push_tool(tool, &mut selected, &mut seen);
                if selected.len() >= max_tool_definitions() {
                    break;
                }
            }
            return selected;
        }

        for name in CORE_DIRECT_TOOL_NAMES {
            self.push_tool_by_name(name, &mut selected, &mut seen);
        }

        selected
    }

    fn push_tool_by_name(
        &self,
        name: &str,
        selected: &mut Vec<ToolDefinition>,
        seen: &mut HashSet<String>,
    ) {
        if selected.len() >= max_tool_definitions() {
            return;
        }
        if let Some(tool) = self.first_by_name(name) {
            push_tool(tool, selected, seen);
        }
    }
}

fn push_tool(
    tool: &ToolDefinition,
    selected: &mut Vec<ToolDefinition>,
    seen: &mut HashSet<String>,
) -> bool {
    if selected.len() >= max_tool_definitions() || !seen.insert(tool.name.clone()) {
        return false;
    }
    selected.push(tool.clone());
    true
}

fn max_tool_definitions() -> usize {
    env::var("TAKOS_AGENT_MAX_TOOL_DEFINITIONS")
        .ok()
        .and_then(|v| v.trim().parse::<usize>().ok())
        .filter(|v| *v >= 1)
        .unwrap_or(OPENAI_MAX_TOOL_DEFINITIONS)
}

#[cfg(test)]
mod tests {
    use super::{RemoteToolCatalog, ToolDefinition, OPENAI_MAX_TOOL_DEFINITIONS};

    fn tool(name: &str) -> ToolDefinition {
        ToolDefinition {
            name: name.to_string(),
            description: format!("{name} description"),
            parameters: serde_json::json!({ "type": "object" }),
            risk_level: Some("low".to_string()),
            side_effects: Some(false),
            durable_idempotency: false,
        }
    }

    #[test]
    fn select_model_tools_caps_openai_tool_count_and_deduplicates_names() {
        let mut tools = (0..150)
            .map(|index| tool(&format!("tool_{index}")))
            .collect::<Vec<_>>();
        tools.push(tool("tool_1"));

        let selected = RemoteToolCatalog::new(tools).select_model_tools();
        let unique_names = selected
            .iter()
            .map(|tool| tool.name.as_str())
            .collect::<std::collections::HashSet<_>>();

        assert_eq!(selected.len(), OPENAI_MAX_TOOL_DEFINITIONS);
        assert_eq!(unique_names.len(), OPENAI_MAX_TOOL_DEFINITIONS);
    }

    #[test]
    fn select_model_tools_keeps_toolbox_plus_core_direct_tools() {
        let mut tools = (0..20)
            .map(|index| tool(&format!("tool_{index}")))
            .collect::<Vec<_>>();
        tools.extend([
            tool("toolbox"),
            tool("web_fetch"),
            tool("create_artifact"),
            tool("skill_list"),
        ]);

        let selected = RemoteToolCatalog::new(tools).select_model_tools();
        let names = selected
            .iter()
            .map(|tool| tool.name.as_str())
            .collect::<Vec<_>>();

        assert_eq!(names, vec!["toolbox", "web_fetch", "create_artifact"]);
    }

    #[test]
    fn select_model_tools_uses_full_catalog_when_toolbox_is_missing() {
        let tools = vec![
            tool("web_fetch"),
            tool("create_artifact"),
            tool("info_unit_search"),
            tool("skill_list"),
        ];

        let selected = RemoteToolCatalog::new(tools).select_model_tools();
        let names = selected
            .iter()
            .map(|tool| tool.name.as_str())
            .collect::<Vec<_>>();

        assert_eq!(
            names,
            vec![
                "web_fetch",
                "create_artifact",
                "info_unit_search",
                "skill_list"
            ]
        );
    }

    #[test]
    fn select_model_tools_uses_full_catalog_only_when_no_core_path_exists() {
        let tools = (0..150)
            .map(|index| tool(&format!("tool_{index}")))
            .collect::<Vec<_>>();

        let selected = RemoteToolCatalog::new(tools).select_model_tools();
        let selected_names = selected
            .iter()
            .map(|tool| tool.name.as_str())
            .collect::<Vec<_>>();

        assert_eq!(selected_names[0], "tool_0");
        assert_eq!(selected.len(), OPENAI_MAX_TOOL_DEFINITIONS);
    }
}
