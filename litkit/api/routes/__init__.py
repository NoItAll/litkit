"""Domain FastAPI routers for the human-facing API (:8765)."""
from __future__ import annotations

from fastapi import FastAPI

from ._shared import HumanAppContext
from . import agent, coding, knowledge, notes, reviews, sources, synthesis, workspace


def register_routes(app: FastAPI, ctx: HumanAppContext) -> None:
    """Mount all human-facing domain routers onto `app`."""
    for mod in (workspace, sources, reviews, knowledge, coding, synthesis, notes, agent):
        app.include_router(mod.build_router(ctx))
