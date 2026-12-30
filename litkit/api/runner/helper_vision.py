"""One-shot figure description helper using existing configured OpenCode LLM endpoints and cropped figure PNGs."""
from __future__ import annotations

import queue
import re
from pathlib import Path
from typing import Any

from ... import grounding
from ...agent import AgentDown, AgentHTTPError, NotSandboxed, format_agent_error
from ...db import require_non_manuscript
from ...model_spec import parse_model_spec
from ...services import sources
from ...services.workspace import escape_prompt_tags, refuse_remote, safe_child
from ._oneshot import _run_oneshot_session

MAX_DESCRIBE_FIGURES = 20
MAX_DESCRIPTION_CHARS = 1500
_REL_FIG_PNG_RE = re.compile(r"^sources/papers/[A-Za-z0-9_-]{1,80}/figures/[A-Za-z0-9_-]{1,80}\.png\Z")


def _clean_description(raw: str) -> str:
    """Sanitize and bound a model-generated figure description to safe plain text (no comments, HTML, or remote embeds)."""
    text = str(raw or "").strip()
    if text.startswith("```") and text.endswith("```"):
        lines = text.splitlines()
        if len(lines) >= 2:
            text = "\n".join(lines[1:-1]).strip()
    text = text.replace("<!--", "").replace("-->", "")
    text = grounding.sanitize_gfm(text)
    text = " ".join(text.split()).strip()
    if len(text) > MAX_DESCRIPTION_CHARS:
        text = text[:MAX_DESCRIPTION_CHARS].rstrip()
    return text


class VisionHelperMixin:
    """Mixin providing visual description of cropped paper figures using the configured OpenCode LLM."""

    def describe_source_figures(
        self,
        ref: str,
        *,
        fig_id: str | None = None,
        model: str | None = None,
        force: bool = False,
    ) -> dict[str, Any]:
        """Inspect cropped figure PNGs for a paper using the configured OpenCode LLM (with optional model override)."""
        src = sources.get_source(self.ws, ref)
        require_non_manuscript(self.ws.db.conn, src["id"], what="figure description")

        all_figs = list(src.get("figures") or [])
        errors: list[dict[str, str]] = []
        skipped = 0

        if fig_id is not None:
            want_fid = str(fig_id).strip()
            match = next((f for f in all_figs if f.get("fig_id") == want_fid), None)
            if match is None:
                raise LookupError(f"figure not found: {want_fid}")
            if match.get("kind") != "figure":
                raise ValueError(f"{want_fid} is not a figure")
            candidates = [match]
        else:
            candidates = [f for f in all_figs if f.get("kind") == "figure"]

        targets: list[dict[str, Any]] = []
        for fig in candidates:
            if not force and str(fig.get("ai_description") or "").strip():
                skipped += 1
                continue
            if not str(fig.get("image_path") or "").strip():
                skipped += 1
                if fig_id is not None:
                    errors.append({"fig_id": str(fig["fig_id"]), "error": "No cropped PNG image available for this figure."})
                continue
            if len(targets) >= MAX_DESCRIBE_FIGURES:
                skipped += 1
                continue
            targets.append(fig)

        settings = self.get_settings()
        raw_model = (
            (model or "").strip()
            or (settings.get("vision_model") or "").strip()
            or (settings.get("default_model") or "").strip()
            or (settings.get("small_model") or "").strip()
            or None
        )
        eff_model = parse_model_spec(raw_model) if raw_model else None

        if not targets:
            return {
                "source_id": src["id"],
                "described": 0,
                "skipped": skipped,
                "errors": errors,
                "figures": sources.get_source(self.ws, src["id"])["figures"],
            }

        try:
            oc_ok = bool((self.oc.check() or {}).get("ok"))
        except Exception:  # noqa: BLE001
            oc_ok = False
        if not oc_ok:
            raise AgentDown("OpenCode agent server is offline; start the agent server to describe figures.")

        sdir = self.ws.source_dir(src["id"], src["kind"])
        described = 0
        for fig in targets:
            fid = str(fig["fig_id"])
            img_rel_raw = str(fig.get("image_path") or "")
            try:
                img_path = safe_child(sdir, img_rel_raw)
            except ValueError as exc:
                skipped += 1
                errors.append({"fig_id": fid, "error": str(exc)})
                continue
            if not img_path.is_file() or img_path.is_symlink():
                skipped += 1
                errors.append({"fig_id": fid, "error": "Cropped figure PNG file is missing."})
                continue
            rel_img = f"sources/papers/{src['id']}/{Path(img_rel_raw).as_posix()}"
            if not _REL_FIG_PNG_RE.fullmatch(rel_img):
                skipped += 1
                errors.append({"fig_id": fid, "error": f"Disallowed figure image path: {rel_img}"})
                continue

            perms = [
                {"action": "*", "resource": "*", "effect": "deny"},
                {"action": "read", "resource": rel_img, "effect": "allow"},
                {"action": "read", "resource": ".*", "effect": "deny"},
                {"action": "read", "resource": "*/.*", "effect": "deny"},
                {"action": "read", "resource": "*.env*", "effect": "deny"},
                {"action": "read", "resource": "sources/manuscripts/*", "effect": "deny"},
            ]
            label = str(fig.get("label") or fid)
            caption = str(fig.get("caption") or "").strip()
            cap_block = (
                f"\n\n<caption-context>\n{escape_prompt_tags(caption[:600])}\n</caption-context>"
                if caption
                else ""
            )
            prompt = (
                f"Use the `read` tool to inspect the cropped figure image at `{rel_img}` ({label}).\n"
                "Return ONLY a concise, factual visual description in 2-4 sentences:\n"
                "- Identify the figure type (e.g., line plot, bar chart, architecture diagram, scatter plot, photo).\n"
                "- State visible axes, labels, categories, or main components.\n"
                "- Summarize key visible trends, comparisons, or legible values.\n"
                "- Do not speculate beyond what is visible; output plain text only with no markdown images, HTML, or URLs."
                f"{cap_block}"
            )
            try:
                reply, err_msg = _run_oneshot_session(
                    self,
                    f"Describe {label}",
                    prompt,
                    model=eff_model,
                    agent="analyst",
                    permissions=perms,
                    timeout=120,
                    require_sandbox=True,
                    capture_error=True,
                )
            except (AgentDown, NotSandboxed):
                raise
            except AgentHTTPError as exc:
                errors.append({"fig_id": fid, "error": format_agent_error(exc)})
                continue
            except queue.Empty:
                errors.append({"fig_id": fid, "error": "Timed out waiting for LLM response."})
                continue
            except Exception as exc:  # noqa: BLE001
                errors.append({"fig_id": fid, "error": str(exc)})
                continue

            if err_msg:
                errors.append({"fig_id": fid, "error": err_msg})
                continue
            desc = _clean_description(reply)
            if not desc:
                errors.append({"fig_id": fid, "error": "Model returned an empty description."})
                continue
            try:
                refuse_remote(desc, where=f"figure_description:{fid}")
            except ValueError as exc:
                errors.append({"fig_id": fid, "error": str(exc)})
                continue

            used_model = eff_model or (getattr(self.oc, "model", None) or None)
            sources.set_figure_description(self.ws, src["id"], fid, desc, model=used_model, actor="agent")
            described += 1

        return {
            "source_id": src["id"],
            "described": described,
            "skipped": skipped,
            "errors": errors,
            "figures": sources.get_source(self.ws, src["id"])["figures"],
        }
