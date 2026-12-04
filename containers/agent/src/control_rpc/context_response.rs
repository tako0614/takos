use serde_json::Value;

use super::{
    ActivatedSkill, RunConfigResponse, SkillResolutionContext, SkillRuntimeContextResponse,
};

pub(super) fn parse_run_config_response(payload: &Value) -> RunConfigResponse {
    RunConfigResponse {
        system_prompt: string_field(payload, &["systemPrompt"]).unwrap_or_default(),
        max_graph_steps: u32_field(payload, &["maxGraphSteps"]),
        max_tool_rounds: u32_field(payload, &["maxToolRounds"]),
        temperature: f32_field(payload, &["temperature"]),
    }
}

pub(super) fn parse_skill_runtime_context_response(payload: &Value) -> SkillRuntimeContextResponse {
    let skills = activated_skill_array_field(payload, &["skills"]);
    let managed_skills = activated_skill_array_field(payload, &["managedSkills", "managed_skills"]);
    let custom_skills = activated_skill_array_field(payload, &["customSkills", "custom_skills"]);

    let resolution_context = payload
        .get("resolutionContext")
        .cloned()
        .or_else(|| payload.get("resolution_context").cloned())
        .and_then(|value| serde_json::from_value::<SkillResolutionContext>(value).ok())
        .unwrap_or_default();

    SkillRuntimeContextResponse {
        locale: string_field(payload, &["locale"]),
        skills,
        managed_skills,
        custom_skills,
        resolution_context,
        available_mcp_server_names: string_array_field(
            payload,
            &["availableMcpServerNames", "available_mcp_server_names"],
        ),
        available_template_ids: string_array_field(
            payload,
            &["availableTemplateIds", "available_template_ids"],
        ),
    }
}

fn string_field(payload: &Value, keys: &[&str]) -> Option<String> {
    keys.iter().find_map(|key| {
        payload
            .get(*key)
            .and_then(Value::as_str)
            .map(ToString::to_string)
    })
}

fn u32_field(payload: &Value, keys: &[&str]) -> Option<u32> {
    keys.iter().find_map(|key| {
        payload
            .get(*key)
            .and_then(Value::as_u64)
            .and_then(|value| u32::try_from(value).ok())
    })
}

fn f32_field(payload: &Value, keys: &[&str]) -> Option<f32> {
    keys.iter().find_map(|key| {
        payload.get(*key).and_then(Value::as_f64).map(|value| {
            // Config knobs (temperature, top_p, etc.) — f32 precision is sufficient.
            #[allow(clippy::cast_possible_truncation)]
            let narrowed = value as f32;
            narrowed
        })
    })
}

fn string_array_field(payload: &Value, keys: &[&str]) -> Vec<String> {
    keys.iter()
        .find_map(|key| {
            payload.get(*key).and_then(Value::as_array).map(|values| {
                values
                    .iter()
                    .filter_map(Value::as_str)
                    .map(ToString::to_string)
                    .collect::<Vec<_>>()
            })
        })
        .unwrap_or_default()
}

fn activated_skill_array_field(payload: &Value, keys: &[&str]) -> Vec<ActivatedSkill> {
    keys.iter()
        .find_map(|key| {
            payload.get(*key).and_then(Value::as_array).map(|values| {
                values
                    .iter()
                    .filter_map(|value| {
                        serde_json::from_value::<ActivatedSkill>(value.clone()).ok()
                    })
                    .collect::<Vec<_>>()
            })
        })
        .unwrap_or_default()
}
