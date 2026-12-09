# A capability discovery (which agent CLIs a runtime offers with a set of
# credentials, and their model lists) is stored under a key that contains the
# core runtime's version (lambda/agents/capabilities-store.js). A new version,
# image or configuration, therefore leaves every stored discovery behind.
#
# Ask the agents function for the discovery of the platform's credentials on
# the core runtime whenever that version changes, so the first member to
# create an intent after a deployment finds it instead of waiting for the
# probe. The function only queues the probe and answers at once (`defer`), and
# reports a failure in its answer instead of raising it, so neither a probe
# that fails nor a runtime that is slow to start its first session fails the
# apply. An error of the invocation itself (the function does not start, or is
# throttled) still does, like any other resource. Without this the first
# request after a deployment makes the discovery itself.
#
# The runtime's default endpoint moves to the new version shortly after the
# update, not with it. The probe runs after the functions and the API are
# updated (depends_on); "Capability discovery" in docs/concepts/architecture.md
# says what a probe that still reaches the previous version leaves behind.
resource "aws_lambda_invocation" "agent_capabilities_fill" {
  function_name = "${var.project_name}-agents-${var.environment}"
  input         = jsonencode({ action = "refresh-capabilities", defer = true })

  triggers = {
    core_runtime_version = module.agentcore.runtime_version
  }

  # The function's code, its permission to invoke itself and the runtime it
  # probes must all be in place first.
  depends_on = [module.lambda, module.api, module.agentcore]
}
