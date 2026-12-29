"""Dual-port FastAPI apps (:8765 human UI/API + SSE, :8766 /agent-mcp/*) and CLI UDS bridge."""
from .agent_app import AGENT_TOOL_ALLOWLIST, SessionInfo, create_agent_app
from .cli_sock import CLI_SOCK_PATH, CLISocketServer, call_cli_socket
from .events import EventBus
from .human_app import create_human_app

__all__ = [
    "AGENT_TOOL_ALLOWLIST",
    "CLI_SOCK_PATH",
    "CLISocketServer",
    "EventBus",
    "SessionInfo",
    "call_cli_socket",
    "create_agent_app",
    "create_human_app",
]
