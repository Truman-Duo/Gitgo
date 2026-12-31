"""One live model route, context window and current request envelope."""
from backend.core.prompt_templates import render_prompt

from .capability_negotiation import apply_provider_runtime, record_provider_changed
from .context_window import ContextWindow
from .turn_guidance import _build_current_turn_envelope


class ProviderRouteRuntime:
    def __init__(self, process, session, provider, route, window, refresh_prompt):
        self.process, self.session, self.provider = process, session, provider
        self.route, self.window, self.refresh_prompt = route, window, refresh_prompt
        self.tools_param = None
        self.discovery = None
        self.envelope = ''
        self._recall_basis = None

    def prepare_envelope(self, tools_param, discovery=None):
        self.tools_param = tools_param
        if discovery is not None:
            self.discovery = discovery
        self.envelope = _build_current_turn_envelope(self.process, tools_param, self.discovery)
        from .provider_context import ContextSections
        from .provider_tool_transport import reference_sections, GUIDANCE
        catalog = reference_sections(tools_param, (self.discovery or {}).get('tool_behaviors'))
        rules = self.envelope.sections.get('runtime.capability', {}).get('task_rules')
        if rules and 'task_mechanism' not in catalog.get('runtime.tool_contracts', {}):
            # Larger tool sets can fill the initial catalog. Preserve just the
            # registered usage example for the owner, once, outside that list.
            from backend.core.prompt_templates import load_prompt
            rules['example'] = load_prompt('tools/task_mechanism').splitlines()[0][:240]
        self.envelope = ContextSections(str(self.envelope), {**self.envelope.sections,
            'runtime.tool_transport':GUIDANCE, **catalog}, scope=self.envelope.scope, transient=self.envelope.transient)
        from backend.core.mechanism_runtime.application import bound_application
        composition = bound_application(self.process)
        if composition:
            sections = composition.context_sections()
            self.envelope = ContextSections(str(self.envelope) + composition.envelope(sections=sections),
                {**self.envelope.sections, **sections}, scope=self.envelope.scope, transient=self.envelope.transient)

    def request_envelope(self, workspace):
        from .experience_context import ExperienceCopies, material_messages
        from backend.core.application.experience_recall import requested_materials
        from backend.core.knowledge.experience_bindings import model_materials
        from .provider_context import ContextSections

        provider_id = self.process.runtime_preferences.get("effective_provider_id", "")
        materials = model_materials(self.process, workspace, provider_id=provider_id)
        recalled = requested_materials(self.process, provider_id)
        copies = ExperienceCopies(materials, recalled)
        self._recall_basis = (provider_id, recalled, workspace, materials) if copies.sources else None
        messages = material_messages(materials, recalled)
        if not recalled and self._show_experience_scope(provider_id):
            messages.append({
                "role": "user", "message_type": "host_experience_scope", "context_purpose": "experience_recall",
                "host_authority": True,
                "content": render_prompt("runtime/experience_scope").rstrip("\n"),
            })
        if not messages:
            return self.envelope
        return ContextSections(str(self.envelope), self.envelope.sections, scope=self.envelope.scope,
                               transient=(*messages, *self.envelope.transient), experience_copies=copies)

    def _show_experience_scope(self, provider_id: str) -> bool:
        from backend.core.application.experience_recall import discovery_setting
        from backend.core.storage.models import StorageBlocked

        storage = self.process.bound_storage
        capability = getattr(self.envelope, "sections", {}).get("runtime.capability", {})
        if not provider_id or storage is None or self.session is None:
            return False
        if "experience_recall" not in capability.get("available_tools", ()):
            return False
        for message in reversed(self.session.messages):
            if message.get("message_type") == "tool_result":
                if message.get("is_error"):
                    continue
                if message.get("_tool_name") in {"list_files", "search_text", "context_search"}:
                    try:
                        return discovery_setting(storage)["enabled"]
                    except StorageBlocked:
                        return False
            elif message.get("role") in {"user", "assistant"}:
                break
        return False

    def verify_recall_input(self, client) -> None:
        if self._recall_basis is None:
            return
        from backend.core.application.experience_recall import requested_materials
        from backend.core.knowledge.experience_bindings import model_materials
        from backend.core.llm_config import LLMConfigManager
        from backend.core.storage.models import ExperienceError
        provider_id, recalled, workspace, materials = self._recall_basis
        configured = next((p for p in LLMConfigManager.load()["providers"] if p["id"] == provider_id), None)
        if (configured is None or getattr(client, "provider_id", None) != provider_id
                or getattr(client, "_base", None) != configured["base_url"].rstrip("/")
                or getattr(client, "_model", None) != configured["model_id"]
                or model_materials(self.process, workspace, provider_id=provider_id) != materials
                or requested_materials(self.process, provider_id) != recalled):
            raise ExperienceError("EXPERIENCE_RECALL_CHANGED", "The experience input or its authorization changed.")

    def selected(self, artifact):
        if artifact.get('event') != 'provider_route_selected':
            return
        self.route = str(artifact['route_key'])
        changed = apply_provider_runtime(self.process, provider_id=artifact['provider_id'], route_key=self.route,
            model_id=artifact['model'], protocol=artifact['protocol'], capabilities=artifact['capabilities'],
            hosted_search_transport=artifact.get('hosted_search_transport', 'unavailable'))
        self.session.bind_provider_route(self.route)
        self.session.model_context_limit = int(artifact['context_window'])
        self.window = ContextWindow(self.session.model_context_limit)
        if changed:
            self.refresh_prompt()
            record_provider_changed(self.session, model_id=self.process.model_id,
                protocol=str(artifact['protocol']), provider_route=self.route)
        self.prepare_envelope(self.tools_param)

    def alignment_notice(self, artifact, initial_route, emit, notice):
        if artifact.get('event') == 'generation_profile_fallback':
            notice('ALIGNMENT_GENERATION_FALLBACK', '模型接口不支持辅助检查的低推理配置；已明确回退到接口默认值。')
        self.selected(artifact)
        if artifact.get('event') == 'provider_route_activated' and hasattr(self.provider, 'activate'):
            artifact = dict(self.provider.activate(self.session, artifact['provider_id'],
                initial_route=initial_route, attempt=artifact.get('attempt', 1)).artifact)
        emit({**artifact, 'phase': 'alignment'})
