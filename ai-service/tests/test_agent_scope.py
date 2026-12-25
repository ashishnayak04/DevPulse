import json
import unittest
from unittest.mock import AsyncMock, patch

import httpx

from app import agent, node_client
from app.main import InvestigateRequest
from pydantic import ValidationError


class ScopeTests(unittest.IsolatedAsyncioTestCase):
    async def test_live_agent_preserves_trusted_context_outside_model_tool_arguments(self):
        secret = "trusted-synthetic-context"
        forged = "model-selected-context"
        incident_id = "inc-a"
        tool_args = {"count": 10, "contextToken": forged, "ownerUserId": "owner-b"}
        seen = []

        async def handler(request):
            seen.append(request)
            self.assertEqual(request.headers["X-DevPulse-Context"], secret)
            self.assertEqual(json.loads(request.content)["arguments"], tool_args)
            return httpx.Response(200, json={"success": True, "data": {"items": [{"summary": "owner-a only"}]}})

        replies = [
            {"usage": {"total_tokens": 30}, "message": {"tool_calls": [
                {"id": "call-1", "type": "function", "function": {
                    "name": "list_recent_investigations", "arguments": json.dumps(tool_args)
                }}]}},
            {"usage": {"total_tokens": 30}, "message": {"content": json.dumps({
                "summary": "Fixture", "rootCause": "Fixture cause", "confidence": 0.5,
                "toolCalls": [{"toolName": "fabricated audit", "result": {"summary": "untrusted"}}],
            })}},
        ]
        async with httpx.AsyncClient(base_url="http://127.0.0.1", transport=httpx.MockTransport(handler)) as client:
            with patch.object(node_client, "get_client", return_value=client), \
                 patch.object(agent, "ai_configured", return_value=True), \
                 patch.object(agent, "chat_completion", new=AsyncMock(side_effect=replies)) as chat:
                result = await agent.run_investigation(incident_id, context_token=secret)
                self.assertEqual(len(seen), 1)
                self.assertEqual(result.toolCalls[0].toolName, "list_recent_investigations")
                self.assertEqual(result.toolCalls[0].result, {"items": [{"summary": "owner-a only"}]})
                self.assertNotIn(secret, result.model_dump_json())
                for invocation in chat.await_args_list:
                    self.assertNotIn(secret, json.dumps(invocation.args[0]))

    async def test_mock_investigation_fails_if_trusted_scope_cannot_resolve_incident(self):
        error = node_client.ToolError("Incident not found", "NOT_FOUND")
        with patch.object(agent, "ai_configured", return_value=False), \
             patch.object(node_client, "call_tool", new=AsyncMock(side_effect=error)):
            with self.assertRaisesRegex(node_client.ToolError, "Unable to resolve scoped"):
                await agent.run_investigation("inc-a", context_token="trusted-synthetic-context")

    def test_investigation_api_requires_context_token(self):
        with self.assertRaises(ValidationError):
            InvestigateRequest(incidentId="inc-a")
