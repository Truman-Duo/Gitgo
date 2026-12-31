"""Task/runtime binding shared by trusted file services."""
class FileCandidateRuntime:
    def __init__(self, pipeline, ctx, registration, owner, tool):
        self.pipeline, self.ctx, self.registration = pipeline, ctx, registration
        self.tool, self.owner = tool, tuple(owner)
        self.workspace = str(ctx.workspace_path)
        self.session_id = ctx.session.session_id
        from backend.core.storage import get_storage
        self.storage = ctx.storage or get_storage(ctx.workspace_path)
        self.last_render = {}

    def is_current(self, *, grant=None):
        from .permission_broker import grant_is_current, tool_contract_digest
        process = self.ctx.process
        if (self.owner != (process.process_id, process.active_task_id or process.process_id)
                or self.ctx.session.session_id != self.session_id or str(self.ctx.workspace_path) != self.workspace):
            return False
        if grant is None:
            return tool_contract_digest(self.tool) == self.registration
        # The broker verifies the grant against the live tool on each call.
        # Bind that same observation to the admitted registration as well.
        return (grant_is_current(grant, process, self.tool)
                and grant["tool_contract_digest"] == self.registration)
