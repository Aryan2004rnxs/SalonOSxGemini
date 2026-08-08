"""Business logic that is unit-testable with no LLM and no HTTP (doc 10 §3).

Layer contract (doc 10 §2): may import `data/`, `db/`, stdlib. Must never
import `tools/`, `agents/`, ADK, or FastAPI — that boundary is what keeps
every rule, computation, and query spec testable without a model or a
running server.
"""
