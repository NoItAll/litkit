"""Notes, note versions, entity references, and synthesis project routes."""
from __future__ import annotations

import asyncio
import re
from typing import Any, Literal

from fastapi import APIRouter, Query
from pydantic import field_validator

from ...models import StrictModel
from ...services import ingest, notes_chats, todos
from ._shared import HumanAppContext, ScopeSpec, dump_scope

_SCOPE_IN_RE = re.compile(r"^[A-Za-z0-9._:/-]{1,120}$")
NoteScope = Literal["research", "grading"]


class NoteFolderCreateBody(StrictModel):
    name: str
    parent_id: str | None = None
    scope: NoteScope = "research"


class NoteFolderUpdateBody(StrictModel):
    name: str | None = None
    parent_id: str | None = None
    clear_parent: bool = False


class NoteMetaUpdateBody(StrictModel):
    title: str | None = None
    folder_id: str | None = None
    clear_folder: bool = False
    project_id: str | None = None
    clear_project: bool = False
    include_in_evidence: bool | None = None


class NoteSaveBody(StrictModel):
    title: str = ""
    body_md: str = ""
    project_id: str | None = None
    clear_project: bool = False
    folder_id: str | None = None
    clear_folder: bool = False
    scope: NoteScope = "research"
    include_in_evidence: bool | None = None
    create_only: bool = False
    expected_hash: str | None = None


class NoteAppendBody(StrictModel):
    text: str
    create_title: str | None = None
    project_id: str | None = None
    folder_id: str | None = None
    scope: NoteScope = "research"


class NoteTodoToggleBody(StrictModel):
    line_no: int
    done: bool
    expected_text: str | None = None


class NoteVersionCreateBody(StrictModel):
    name: str = ""
    description: str = ""


class NoteVersionUpdateBody(StrictModel):
    name: str | None = None
    description: str | None = None


class NoteVersionRestoreBody(StrictModel):
    save_current_name: str | None = None
    save_current_description: str = ""


class NotePointCheckBody(StrictModel):
    model: str | None = None
    scope_in: str | None = None

    @field_validator("scope_in")
    @classmethod
    def _valid_scope_in(cls, v: str | None) -> str | None:
        if v is None:
            return None
        s = v.strip()
        if not s:
            return None
        if s.startswith("-") or not _SCOPE_IN_RE.match(s):
            raise ValueError("scope_in must match ^[A-Za-z0-9._:/-]{1,120}$ and not start with '-'")
        return s


class SynthProjectCreateBody(StrictModel):
    title: str
    description: str = ""
    scope: ScopeSpec | None = None
    slug: str | None = None


class SynthProjectUpdateBody(StrictModel):
    title: str | None = None
    description: str | None = None
    scope: ScopeSpec | None = None


def build_router(ctx: HumanAppContext) -> APIRouter:
    router = APIRouter()
    ws, runner = ctx.ws, ctx.runner

    @router.get("/api/references/suggest")
    def api_suggest_references(
        q: str = "",
        kind: str | None = None,
        limit: int = Query(30, ge=1, le=100),
        scope: NoteScope = "research",
    ) -> dict[str, Any]:
        return notes_chats.suggest_references(ws, q=q, kind=kind, limit=limit, scope=scope)

    @router.get("/api/references/resolve")
    def api_resolve_reference(
        target: str = Query(...),
        scope: NoteScope = "research",
    ) -> dict[str, Any]:
        if scope == "research":
            ingest.ensure_workspace_pdf_page_labels(ws)
        return notes_chats.resolve_reference(ws, target, scope=scope)

    @router.get("/api/note-folders")
    def api_list_note_folders(scope: NoteScope = "research") -> list[dict[str, Any]]:
        return notes_chats.list_note_folders(ws, scope=scope)

    @router.post("/api/note-folders")
    def api_create_note_folder(body: NoteFolderCreateBody) -> dict[str, Any]:
        return notes_chats.create_note_folder(ws, body.name, parent_id=body.parent_id, scope=body.scope, actor="human")

    @router.patch("/api/note-folders/{ref}")
    def api_update_note_folder(ref: str, body: NoteFolderUpdateBody) -> dict[str, Any]:
        return notes_chats.update_note_folder(
            ws,
            ref,
            name=body.name,
            parent_id=body.parent_id,
            clear_parent=body.clear_parent,
            actor="human",
        )

    @router.delete("/api/note-folders/{ref}")
    def api_delete_note_folder(ref: str) -> dict[str, Any]:
        return notes_chats.delete_note_folder(ws, ref, actor="human")

    @router.get("/api/notes")
    def api_list_notes(
        project_id: str | None = None,
        folder_id: str | None = None,
        include_subfolders: bool = True,
        scope: NoteScope = "research",
    ) -> list[dict[str, Any]]:
        return notes_chats.list_notes(
            ws,
            project_id=project_id,
            folder_id=folder_id,
            include_subfolders=include_subfolders,
            scope=scope,
        )

    @router.get("/api/note-todos")
    def api_list_note_todos(
        notes: list[str] | None = Query(None),
        folders: list[str] | None = Query(None),
        deadline: str = "all",
        days: int | None = Query(None, ge=0, le=365),
        date_from: str | None = None,
        date_to: str | None = None,
        include_done: bool = True,
        today: str | None = None,
        scope: NoteScope = "research",
    ) -> dict[str, Any]:
        return todos.list_note_todos(
            ws,
            notes=notes,
            folders=folders,
            deadline=deadline,
            days=days,
            date_from=date_from,
            date_to=date_to,
            include_done=include_done,
            today=today,
            scope=scope,
        )

    @router.get("/api/notes/{ref}")
    def api_get_note(ref: str, scope: NoteScope | None = None) -> dict[str, Any]:
        return notes_chats.get_note(ws, ref, scope=scope)

    @router.put("/api/notes/{slug}")
    def api_save_note(slug: str, body: NoteSaveBody) -> dict[str, Any]:
        return notes_chats.upsert_note(
            ws,
            slug,
            title=body.title,
            body_md=body.body_md,
            project_id=body.project_id,
            clear_project=body.clear_project,
            folder_id=body.folder_id,
            clear_folder=body.clear_folder,
            scope=body.scope,
            include_in_evidence=body.include_in_evidence,
            create_only=body.create_only,
            expected_hash=body.expected_hash,
            actor="human",
        )

    @router.patch("/api/notes/{ref}")
    def api_update_note_meta(ref: str, body: NoteMetaUpdateBody) -> dict[str, Any]:
        return notes_chats.update_note_meta(
            ws,
            ref,
            title=body.title,
            folder_id=body.folder_id,
            clear_folder=body.clear_folder,
            project_id=body.project_id,
            clear_project=body.clear_project,
            include_in_evidence=body.include_in_evidence,
            actor="human",
        )

    @router.delete("/api/notes/{ref}")
    def api_delete_note(ref: str) -> dict[str, Any]:
        notes_chats.delete_note(ws, ref, actor="human")
        return {"deleted": True, "ref": ref}

    @router.post("/api/notes/{ref}/append")
    def api_append_note(ref: str, body: NoteAppendBody) -> dict[str, Any]:
        return notes_chats.append_to_note(
            ws,
            ref,
            body.text,
            create_title=body.create_title,
            project_id=body.project_id,
            folder_id=body.folder_id,
            scope=body.scope,
            actor="human",
        )

    @router.post("/api/notes/{ref}/todos/toggle")
    def api_toggle_note_todo(ref: str, body: NoteTodoToggleBody) -> dict[str, Any]:
        return todos.toggle_note_todo(
            ws,
            ref,
            line_no=body.line_no,
            done=body.done,
            expected_text=body.expected_text,
            actor="human",
        )

    @router.post("/api/notes/{ref}/approve")
    def api_approve_note(ref: str) -> dict[str, Any]:
        return notes_chats.approve_note(ws, ref, actor="human")

    @router.get("/api/notes/{ref}/linked-sources")
    def api_note_linked_sources(ref: str) -> list[dict[str, Any]]:
        return notes_chats.get_note_linked_sources(ws, ref)

    @router.get("/api/notes/{ref}/links")
    def api_note_links(ref: str) -> dict[str, Any]:
        return notes_chats.get_note_links(ws, ref)

    @router.get("/api/notes/{ref}/versions")
    def api_list_note_versions(ref: str) -> list[dict[str, Any]]:
        return notes_chats.list_note_versions(ws, ref)

    @router.post("/api/notes/{ref}/versions")
    def api_create_note_version(ref: str, body: NoteVersionCreateBody) -> dict[str, Any]:
        return notes_chats.create_note_version(
            ws,
            ref,
            name=body.name,
            description=body.description,
            actor="human",
        )

    @router.patch("/api/notes/{ref}/versions/{version_id}")
    def api_update_note_version(ref: str, version_id: str, body: NoteVersionUpdateBody) -> dict[str, Any]:
        return notes_chats.update_note_version(
            ws,
            ref,
            version_id,
            name=body.name,
            description=body.description,
            actor="human",
        )

    @router.delete("/api/notes/{ref}/versions/{version_id}")
    def api_delete_note_version(ref: str, version_id: str) -> dict[str, Any]:
        return notes_chats.delete_note_version(ws, ref, version_id, actor="human")

    @router.post("/api/notes/{ref}/versions/{version_id}/restore")
    def api_restore_note_version(ref: str, version_id: str, body: NoteVersionRestoreBody | None = None) -> dict[str, Any]:
        b = body or NoteVersionRestoreBody()
        return notes_chats.restore_note_version(
            ws,
            ref,
            version_id,
            save_current_name=b.save_current_name,
            save_current_description=b.save_current_description,
            actor="human",
        )

    @router.post("/api/notes/{ref}/point-check")
    async def api_note_point_check(ref: str, body: NotePointCheckBody | None = None) -> dict[str, Any]:
        b = body or NotePointCheckBody()
        note = notes_chats.get_note(ws, ref)
        if note.get("scope") == "grading":
            raise ValueError("point-check is only available for research notes")
        args = f"--note {note['slug']}"
        if b.scope_in and b.scope_in.strip():
            args += f" --in {b.scope_in.strip()}"
        return await asyncio.to_thread(runner.start_job, cmd="verify", text=args, model=b.model)

    @router.get("/api/synth/projects")
    def api_list_synth_projects() -> list[dict[str, Any]]:
        return notes_chats.list_synth_projects(ws)

    @router.post("/api/synth/projects")
    def api_create_synth_project(body: SynthProjectCreateBody) -> dict[str, Any]:
        return notes_chats.create_synth_project(
            ws,
            title=body.title,
            description=body.description,
            scope=dump_scope(body.scope),
            slug=body.slug,
            actor="human",
        )

    @router.get("/api/synth/projects/{ref}")
    def api_get_synth_project(ref: str) -> dict[str, Any]:
        return notes_chats.get_synth_project(ws, ref)

    @router.patch("/api/synth/projects/{ref}")
    def api_update_synth_project(ref: str, body: SynthProjectUpdateBody) -> dict[str, Any]:
        return notes_chats.update_synth_project(
            ws,
            ref,
            title=body.title,
            description=body.description,
            scope=dump_scope(body.scope),
            actor="human",
        )

    @router.delete("/api/synth/projects/{ref}")
    def api_delete_synth_project(ref: str) -> dict[str, Any]:
        return notes_chats.delete_synth_project(ws, ref, actor="human")

    return router
