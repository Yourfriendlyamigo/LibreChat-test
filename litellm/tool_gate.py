"""
LiteLLM pre-call hook that removes MCP tools the user's message does not need,
before the request reaches the model. Models cannot call tools they never see.

How it decides, for each MCP tool (name contains "_mcp_"):
  * keep it if a meaningful word from the tool name appears in the message, or
  * keep it if the message is semantically close to the tool's description
    (local nomic-embed-text via Ollama, cosine similarity >= TOOL_GATE_THRESHOLD).
Non-MCP tools (file search, etc.) are never touched.

Safety:
  * Only runs on a fresh user turn. Mid tool-loop (last message is a tool result
    or assistant tool call) the request is left unchanged.
  * Fails open: any error keeps all tools.
  * TOOL_GATE_MODE=off | log | enforce   (log = decide and log, but change nothing)
"""

import math
import os
import re
from typing import Any, Literal, Optional

import httpx
from litellm._logging import verbose_proxy_logger
from litellm.integrations.custom_logger import CustomLogger

MCP_DELIMITER = "_mcp_"
GREETING = re.compile(
    r"^\s*(hi|hey|hello|yo|salam|salaam|marhaba|good (morning|afternoon|evening)|"
    r"thanks?( you)?|thank you|ok(ay)?|cool|great|nice|bye|goodbye|how are you)\b[\s!.?]*$",
    re.IGNORECASE,
)
STOP_WORDS = {
    "get", "set", "list", "create", "update", "delete", "fetch", "find", "search",
    "read", "write", "the", "a", "an", "of", "for", "by", "to", "and", "or", "id",
    "info", "data", "item", "items", "all", "new", "run", "tool", "mcp",
}


def _env_float(name: str, default: float) -> float:
    try:
        return float(os.environ.get(name, default))
    except ValueError:
        return default


MODE = os.environ.get("TOOL_GATE_MODE", "enforce").lower()
THRESHOLD = _env_float("TOOL_GATE_THRESHOLD", 0.55)
EMBED_URL = os.environ.get("TOOL_GATE_EMBED_URL", "http://ollama:11434/api/embed")
EMBED_MODEL = os.environ.get("TOOL_GATE_EMBED_MODEL", "nomic-embed-text")
EMBED_TIMEOUT = _env_float("TOOL_GATE_TIMEOUT_SECONDS", 2.0)


def _message_text(message: dict) -> str:
    content = message.get("content")
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return " ".join(
            part.get("text", "") for part in content if isinstance(part, dict) and part.get("type") == "text"
        )
    return ""


def _tool_function(tool: dict) -> dict:
    return tool.get("function", tool) if isinstance(tool, dict) else {}


def _tool_name(tool: dict) -> str:
    return str(_tool_function(tool).get("name", ""))


def _is_mcp_tool(tool: dict) -> bool:
    return MCP_DELIMITER in _tool_name(tool)


def _name_keywords(name: str) -> set[str]:
    base = name.split(MCP_DELIMITER)[0]
    words = re.split(r"[_\-\s]+|(?<=[a-z])(?=[A-Z])", base)
    return {w.lower() for w in words if len(w) > 2 and w.lower() not in STOP_WORDS}


def _cosine(a: list[float], b: list[float]) -> float:
    dot = sum(x * y for x, y in zip(a, b))
    norm = math.sqrt(sum(x * x for x in a)) * math.sqrt(sum(y * y for y in b))
    return dot / norm if norm else 0.0


class ToolGate(CustomLogger):
    def __init__(self) -> None:
        super().__init__()
        self._doc_cache: dict[str, list[float]] = {}

    async def _embed(self, texts: list[str]) -> list[list[float]]:
        async with httpx.AsyncClient(timeout=EMBED_TIMEOUT) as client:
            response = await client.post(EMBED_URL, json={"model": EMBED_MODEL, "input": texts})
            response.raise_for_status()
            return response.json()["embeddings"]

    async def _tool_vectors(self, tools: list[dict]) -> list[list[float]]:
        docs = []
        for tool in tools:
            fn = _tool_function(tool)
            name = _tool_name(tool).split(MCP_DELIMITER)[0].replace("_", " ")
            docs.append(f"search_document: {name}. {fn.get('description', '')}"[:2000])
        missing = [d for d in docs if d not in self._doc_cache]
        if missing:
            for doc, vector in zip(missing, await self._embed(missing)):
                self._doc_cache[doc] = vector
        return [self._doc_cache[d] for d in docs]

    async def _relevant(self, text: str, tools: list[dict]) -> tuple[list[dict], dict[str, float]]:
        if GREETING.match(text):
            return [], {}
        lowered = text.lower()
        query_vector = (await self._embed([f"search_query: {text[:2000]}"]))[0]
        vectors = await self._tool_vectors(tools)
        kept, scores = [], {}
        for tool, vector in zip(tools, vectors):
            name = _tool_name(tool)
            score = _cosine(query_vector, vector)
            scores[name] = round(score, 3)
            keyword_hit = any(re.search(rf"\b{re.escape(k)}\b", lowered) for k in _name_keywords(name))
            if keyword_hit or score >= THRESHOLD:
                kept.append(tool)
        return kept, scores

    async def async_pre_call_hook(
        self,
        user_api_key_dict: Any,
        cache: Any,
        data: dict,
        call_type: Literal[
            "completion", "text_completion", "embeddings", "image_generation",
            "moderation", "audio_transcription", "pass_through_endpoint", "rerank",
        ],
    ) -> Optional[dict]:
        if MODE == "off" or call_type != "completion":
            return data
        tools = data.get("tools") or []
        messages = data.get("messages") or []
        if not tools or not messages or messages[-1].get("role") != "user":
            return data

        mcp_tools = [t for t in tools if _is_mcp_tool(t)]
        if not mcp_tools:
            return data
        other_tools = [t for t in tools if not _is_mcp_tool(t)]
        text = _message_text(messages[-1]).strip()

        try:
            kept, scores = await self._relevant(text, mcp_tools)
        except Exception as error:  # fail open
            verbose_proxy_logger.warning("tool_gate: keeping all tools (%s)", error)
            return data

        removed = [_tool_name(t) for t in mcp_tools if t not in kept]
        verbose_proxy_logger.info(
            "tool_gate mode=%s kept=%s removed=%s scores=%s msg=%r",
            MODE, [_tool_name(t) for t in kept], removed, scores, text[:80],
        )
        if MODE != "enforce" or not removed:
            return data

        remaining = other_tools + kept
        if remaining:
            data["tools"] = remaining
        else:
            data.pop("tools", None)
            data.pop("tool_choice", None)
            data.pop("parallel_tool_calls", None)
        return data


tool_gate = ToolGate()
