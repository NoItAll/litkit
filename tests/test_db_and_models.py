"""Unit tests for Phase 1: SQLite schema, unified ownership/promotion, DTOs, FTS5/embeddings, and Undo."""
from __future__ import annotations

import json
import math
import os
import sqlite3
import tempfile
import threading
import time
import unittest
from pathlib import Path
from types import MappingProxyType

import numpy as np
from pydantic import ValidationError

from litkit.db import (
    AuthorityError,
    Database,
    EmbeddingStore,
    ManuscriptError,
    UndoConflictError,
    embed_key,
    entity_history,
    fts_query,
    fts_search,
    promote_record_to_human,
    require_non_manuscript,
    require_quote_writable,
    require_write_permission,
    text_hash,
    undo_session,
    upsert_search_unit,
)
from litkit.models import (
    AgentBlindWriteInput,
    AgentEvalFindingInput,
    AgentItemCreateInput,
    AgentItemUpdateInput,
    AgentProposalInput,
    AgentQuoteInput,
    AgentVizSaveInput,
    canonical_digest,
    compute_check_state,
    forbid_user_keys,
    grade_overall,
    new_provenance,
    now_iso,
    promote_to_human,
)


def _seed_source(db: Database, sid: str = "src-1", slug: str = "smith-2024-study", kind: str = "paper") -> None:
    ts = now_iso()
    with db.transaction(actor="human", summary=f"add {slug}") as tx:
        tx.insert_row(
            "sources",
            {
                "id": sid,
                "slug": slug,
                "kind": kind,
                "title": "A Study",
                "owner": "human",
                "origin_actor": "human",
                "created_at": ts,
                "updated_at": ts,
                "approved_at": ts,
            },
            {"id": sid},
        )


class TestModelsAndDatabase(unittest.TestCase):
    def test_file_db_pragmas_and_permissions(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / ".litkit" / "litkit.db"
            db = Database(db_path)
            try:
                self.assertEqual(db.conn.execute("PRAGMA foreign_keys").fetchone()[0], 1)
                self.assertEqual(db.conn.execute("PRAGMA journal_mode").fetchone()[0].lower(), "wal")
                self.assertEqual(db.conn.execute("PRAGMA trusted_schema").fetchone()[0], 0)
                mode = os.stat(db_path).st_mode & 0o777
                self.assertEqual(mode, 0o600)
                # Ensure enable_load_extension is never referenced in litkit/db/
                for p in (Path("litkit/db")).glob("*.py"):
                    self.assertNotIn("enable_load_extension", p.read_text(encoding="utf-8"))
            finally:
                db.close()

    def test_schema_check_constraints(self) -> None:
        db = Database(":memory:")
        ts = now_iso()
        with self.assertRaises(sqlite3.IntegrityError):
            with db.transaction(actor="human") as tx:
                tx.insert_row(
                    "sources",
                    {
                        "id": "bad-1",
                        "slug": "bad-1",
                        "kind": "invalid_kind",
                        "title": "Bad",
                        "owner": "human",
                        "origin_actor": "human",
                        "created_at": ts,
                        "updated_at": ts,
                    },
                    {"id": "bad-1"},
                )
        with self.assertRaises(sqlite3.IntegrityError):
            with db.transaction(actor="human") as tx:
                tx.insert_row(
                    "items",
                    {
                        "id": "fn-1",
                        "kind": "finding",
                        "statement": "x",
                        "owner": "me",  # must be 'human' | 'agent'
                        "origin_actor": "human",
                        "created_at": ts,
                        "updated_at": ts,
                    },
                    {"id": "fn-1"},
                )
        db.close()

    def test_ownership_promotion_cascades_and_blocks_agents_even_when_expired(self) -> None:
        db = Database(":memory:")
        _seed_source(db)
        ts = now_iso()
        with db.transaction(actor="agent", session_id="ses-1", tool="k_add") as tx:
            tx.insert_row(
                "quotes",
                {
                    "id": "q-abc123",
                    "source_id": "src-1",
                    "text": "Effect size was d = 0.42.",
                    "owner": "agent",
                    "origin_actor": "agent",
                    "origin_model": "anthropic/claude-sonnet",
                    "created_at": ts,
                    "updated_at": ts,
                },
                {"id": "q-abc123"},
            )
            tx.insert_row(
                "items",
                {
                    "id": "fn-abc123",
                    "kind": "finding",
                    "statement": "Intervention showed moderate effect (d = 0.42).",
                    "source_id": "src-1",
                    "owner": "agent",
                    "origin_actor": "agent",
                    "origin_model": "anthropic/claude-sonnet",
                    "created_at": ts,
                    "updated_at": ts,
                    "check_state": "unchecked",
                },
                {"id": "fn-abc123"},
            )
            tx.insert_row("item_quotes", {"item_id": "fn-abc123", "quote_id": "q-abc123", "position": 0}, {"item_id": "fn-abc123", "quote_id": "q-abc123"})

        # Before approval, agent may still update its own unreviewed item & quote
        item_row = dict(db.conn.execute("SELECT * FROM items WHERE id = 'fn-abc123'").fetchone())
        require_write_permission(item_row, "agent", entity="item fn-abc123")
        require_quote_writable(db.conn, "q-abc123", "agent")

        # Human approves item -> promotes owner to 'human', keeps immutable origin_model, cascades to backing quote
        sig = canonical_digest({"statement": item_row["statement"]})
        with db.transaction(actor="human", tool="k_check", summary="approve fn-abc123") as tx:
            promoted = promote_record_to_human(
                tx,
                "items",
                {"id": "fn-abc123"},
                check_sig=sig,
                check_note="verified against table 2",
                cascade_quote_ids=["q-abc123"],
            )

        self.assertEqual(promoted["owner"], "human")
        self.assertEqual(promoted["origin_actor"], "agent")
        self.assertEqual(promoted["origin_model"], "anthropic/claude-sonnet")
        self.assertEqual(promoted["check_state"], "checked")
        self.assertIsNotNone(promoted["approved_at"])

        qrow = dict(db.conn.execute("SELECT * FROM quotes WHERE id = 'q-abc123'").fetchone())
        self.assertEqual(qrow["owner"], "human")
        self.assertEqual(qrow["origin_actor"], "agent")
        self.assertEqual(qrow["origin_model"], "anthropic/claude-sonnet")
        self.assertEqual(qrow["check_state"], "checked")

        # Agent is now blocked from mutating either the item or its backing quote
        with self.assertRaises(AuthorityError):
            require_write_permission(promoted, "agent", entity="item fn-abc123")
        with self.assertRaises(AuthorityError):
            require_quote_writable(db.conn, "q-abc123", "agent")

        # Even if upstream inputs change and check_state expires ('expired' / ↻), owner stays 'human'!
        expired_state = compute_check_state(stored_state="checked", stored_sig=sig, current_sig="different-sig")
        self.assertEqual(expired_state, "expired")
        with db.transaction(actor="human", record_revision=False) as tx:
            expired_row = tx.update_row("items", {"id": "fn-abc123"}, {"check_state": "expired"})
        self.assertEqual(expired_row["owner"], "human")
        with self.assertRaises(AuthorityError):
            require_write_permission(expired_row, "agent", entity="item fn-abc123")
        db.close()

    def test_cascading_quote_lock_blocks_agent_even_if_quote_still_agent_owned(self) -> None:
        db = Database(":memory:")
        _seed_source(db)
        ts = now_iso()
        with db.transaction(actor="human") as tx:
            tx.insert_row(
                "quotes",
                {"id": "q-1", "source_id": "src-1", "text": "N = 120", "owner": "agent", "origin_actor": "agent", "created_at": ts, "updated_at": ts},
                {"id": "q-1"},
            )
            tx.insert_row(
                "source_profile_fields",
                {"source_id": "src-1", "field": "population", "value": "N = 120 adults", "quote_id": "q-1", "owner": "human", "origin_actor": "human", "created_at": ts, "updated_at": ts, "approved_at": ts, "check_state": "checked"},
                {"source_id": "src-1", "field": "population"},
            )
        with self.assertRaises(AuthorityError):
            require_quote_writable(db.conn, "q-1", "agent")
        db.close()

    def test_agent_dtos_forbid_authority_fields_and_nan(self) -> None:
        with self.assertRaises(ValidationError):
            AgentItemCreateInput(kind="finding", statement="x", owner="human")  # type: ignore[call-arg]
        with self.assertRaises(ValidationError):
            AgentQuoteInput(source_id="src-1", text="hi", check_state="checked")  # type: ignore[call-arg]
        with self.assertRaises(ValidationError):
            AgentProposalInput(kind="edit", target_type="item", target_id="fn-1", after={"statement": "ok", "owner": "human"})
        with self.assertRaises(ValidationError):
            AgentProposalInput(kind="link", target_type="item", target_id="fn-1", after={"rel": "supports"}, score=math.nan)
        with self.assertRaises(ValidationError):
            AgentBlindWriteInput(review_id="r-1", source_id="s-1", cells={"c1": {"value": "1", "checked": True}})
        with self.assertRaises(ValidationError):
            AgentEvalFindingInput(review_id="r-1", category="own_results", verdict_kind="overstated", payload={"nested": {"retracted": True}})
        with self.assertRaises(ValidationError):
            AgentVizSaveInput(slug="v1", title="V", spec={"nodes": [{"check_state": "checked"}]})

        # Valid agent DTO passes cleanly
        ok = AgentItemCreateInput(kind="finding", statement="Valid finding", source_id="src-1")
        self.assertEqual(ok.statement, "Valid finding")

        # Optional ID fields reject empty/whitespace strings while allowing None and non-blank IDs
        for blank in ("", "   "):
            for fld in ("about_work_id", "about_source_id", "study_id", "from_note_id"):
                with self.subTest(cls="AgentItemCreateInput", field=fld, value=blank):
                    with self.assertRaises(ValidationError):
                        AgentItemCreateInput(kind="finding", statement="Valid", **{fld: blank})
            for fld in ("about_work_id", "about_source_id"):
                with self.subTest(cls="AgentItemUpdateInput", field=fld, value=blank):
                    with self.assertRaises(ValidationError):
                        AgentItemUpdateInput(**{fld: blank})
            for fld in ("source_id", "collection_id"):
                with self.subTest(cls="AgentVizSaveInput", field=fld, value=blank):
                    with self.assertRaises(ValidationError):
                        AgentVizSaveInput(slug="v1", title="V", spec={"kind": "graph", "nodes": [], "edges": []}, **{fld: blank})
        self.assertEqual(AgentItemUpdateInput(about_work_id=None, about_source_id="src-1").about_source_id, "src-1")
        self.assertEqual(
            AgentVizSaveInput(slug="v1", title="V", spec={"kind": "graph", "nodes": [], "edges": []}, source_id="src-1", collection_id=None).source_id,
            "src-1",
        )

    def test_provenance_and_grade_helpers(self) -> None:
        p = new_provenance("agent", "openai/gpt-5")
        self.assertEqual(p.owner, "agent")
        self.assertIsNone(p.approved_at)
        p2 = promote_to_human(p)
        self.assertEqual(p2.owner, "human")
        self.assertEqual(p2.origin_actor, "agent")
        self.assertEqual(p2.origin_model, "openai/gpt-5")
        self.assertIsNotNone(p2.approved_at)
        self.assertEqual(grade_overall("randomised", {"risk_of_bias": "serious", "imprecision": "very serious"}), "very low")
        self.assertEqual(grade_overall("observational", {"inconsistency": "not serious"}), "low")

    def test_manuscript_isolation_and_single_query_slug_rename(self) -> None:
        db = Database(":memory:")
        _seed_source(db, sid="ms-1", slug="draft-v1", kind="manuscript")
        _seed_source(db, sid="src-1", slug="old-slug", kind="paper")
        with self.assertRaises(ManuscriptError):
            require_non_manuscript(db.conn, "ms-1")
        with self.assertRaises(ManuscriptError):
            with db.transaction(actor="human") as tx:
                upsert_search_unit(
                    tx,
                    {
                        "unit_id": "chunk:ms-1:p1",
                        "unit_type": "chunk",
                        "unit_kind": "paragraph",
                        "source_id": "ms-1",
                        "ref_id": "p1",
                        "text": "Unpublished draft results",
                        "embed_text": "Unpublished draft results",
                    },
                )
        # Single-query slug rename preserves quote FK integrity
        ts = now_iso()
        with db.transaction(actor="human") as tx:
            tx.insert_row(
                "quotes",
                {"id": "q-9", "source_id": "src-1", "text": "Verbatim", "owner": "human", "origin_actor": "human", "created_at": ts, "updated_at": ts, "approved_at": ts, "check_state": "checked"},
                {"id": "q-9"},
            )
            tx.update_row("sources", {"id": "src-1"}, {"slug": "new-slug"})
        joined = db.conn.execute("SELECT s.slug, q.text FROM quotes q JOIN sources s ON s.id = q.source_id WHERE q.id = 'q-9'").fetchone()
        self.assertEqual((joined["slug"], joined["text"]), ("new-slug", "Verbatim"))
        db.close()

    def test_fts5_injection_safety_and_float32_embeddings_hybrid_search(self) -> None:
        db = Database(":memory:")
        _seed_source(db, sid="src-1", slug="p1", kind="paper")
        store = EmbeddingStore(db)

        q_safe = fts_query('COVID-19 NEAR(a, b) NOT foo* "bar" (a+)+$')
        self.assertNotIn("NEAR(", q_safe)
        self.assertIn('"COVID-19"', q_safe)

        u1_text = "Randomized trial of cognitive training improved working memory."
        u2_text = "Observational survey of sleep duration in adolescents."
        with db.transaction(actor="human") as tx:
            upsert_search_unit(tx, {"unit_id": "u1", "unit_type": "chunk", "unit_kind": "paragraph", "source_id": "src-1", "ref_id": "b1", "text": u1_text, "embed_text": u1_text, "is_blind": True})
            upsert_search_unit(tx, {"unit_id": "u2", "unit_type": "figure", "unit_kind": "figure", "source_id": "src-1", "ref_id": "fig-1", "text": u2_text, "embed_text": u2_text, "is_blind": False})
            k1 = embed_key("ollama", "m1", "", text_hash(u1_text))
            k2 = embed_key("ollama", "m1", "", text_hash(u2_text))
            store.put(tx, "ollama", "m1", [(k1, np.array([1.0, 0.0, 0.0], dtype=np.float32)), (k2, np.array([0.0, 1.0, 0.0], dtype=np.float32))])

        # Lexical FTS5 handles punctuation/operators safely
        lex = fts_search(db, 'working-memory NEAR(1,2) "NOT"')
        self.assertEqual([r["unit_id"] for r in lex], ["u1"])

        # Hybrid RRF ranks u2 first for a vector aligned with u2, with normalized (0, 1] score and cosine
        hits, mode = store.hybrid_search("sleep", query_vec=np.array([0.0, 1.0, 0.0], dtype=np.float32), provider="ollama", model="m1")
        self.assertEqual(mode, "hybrid")
        self.assertEqual(hits[0]["unit_id"], "u2")
        self.assertAlmostEqual(hits[0]["score"], 1.0, places=4)
        self.assertAlmostEqual(hits[0]["cosine"], 1.0, places=4)

        # Blind mode excludes non-blind figure description unit
        blind_hits, _ = store.hybrid_search("sleep", query_vec=np.array([0.0, 1.0, 0.0], dtype=np.float32), provider="ollama", model="m1", blind=True)
        self.assertEqual([h["unit_id"] for h in blind_hits], ["u1"])

        # Dimension mismatch rejected
        with self.assertRaises(ValueError):
            with db.transaction(actor="human") as tx:
                store.put(tx, "ollama", "m1", [("k-bad", np.array([1.0, 0.0], dtype=np.float32))])
        db.close()

    def test_embedding_epoch_isolation_partial_coverage_argpartition_and_prune(self) -> None:
        db = Database(":memory:")
        _seed_source(db, sid="src-1", slug="p1", kind="paper")
        _seed_source(db, sid="src-2", slug="p2", kind="paper")
        store = EmbeddingStore(db)

        # Seed 150 units (> k_cand=100) across src-1 (140) and src-2 (10) so both argpartition and broad/narrow paths run
        rng = np.random.default_rng(7)
        vecs = rng.normal(size=(150, 8)).astype(np.float32)
        target_vec = np.array([1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0], dtype=np.float32)
        vecs[42] = target_vec
        vecs[145] = np.array([0.99, 0.1, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0], dtype=np.float32)

        with db.transaction(actor="human") as tx:
            entries = []
            for i in range(150):
                sid = "src-1" if i < 140 else "src-2"
                txt = f"Passage number {i} discussing neural retrieval benchmark."
                upsert_search_unit(
                    tx,
                    {
                        "unit_id": f"u{i}",
                        "unit_type": "chunk",
                        "unit_kind": "paragraph",
                        "source_id": sid,
                        "ref_id": f"b{i}",
                        "text": txt,
                        "embed_text": txt,
                        "is_blind": True,
                    },
                )
                entries.append((embed_key("ollama", "m1", "", text_hash(txt)), vecs[i]))
            store.put(tx, "ollama", "m1", entries)
            # Also store a vector for an old/inactive model
            store.put(tx, "ollama", "old-model", [("old-k", target_vec)])

        # Load matrix into cache
        _, _, mat_before = store._load_model_matrix("ollama", "m1")
        emb_ep_before = db.embeddings_epoch

        # Writing to search_units does not bump db.embeddings_epoch, so cached matrix is NOT reloaded
        new_txt = "Unindexed brand new note about quantum widgets."
        with db.transaction(actor="human") as tx:
            upsert_search_unit(
                tx,
                {
                    "unit_id": "u-new",
                    "unit_type": "note",
                    "unit_kind": "note",
                    "source_id": None,
                    "ref_id": "n-1",
                    "text": new_txt,
                    "embed_text": new_txt,
                    "is_blind": False,
                },
            )
        self.assertEqual(db.embeddings_epoch, emb_ep_before)
        _, _, mat_after = store._load_model_matrix("ollama", "m1")
        self.assertIs(mat_after, mat_before)

        # Broad hybrid search with 1 unindexed unit stays hybrid, logs WARNING, finds top vector u42 AND lexical u-new
        stats: dict[str, int] = {}
        with self.assertLogs("litkit.db.search_store", level="WARNING") as cm:
            hits, mode = store.hybrid_search(
                "quantum widgets",
                query_vec=target_vec,
                provider="ollama",
                model="m1",
                limit=5,
                stats=stats,
            )
        self.assertEqual(mode, "hybrid")
        self.assertEqual(stats, {"total": 151, "embedded": 150, "unindexed": 1})
        self.assertTrue(any("1/151 in-scope units missing embeddings" in m for m in cm.output))
        hit_ids = [h["unit_id"] for h in hits]
        self.assertIn("u42", hit_ids)
        self.assertIn("u-new", hit_ids)

        # Narrow scoped search (10/150 < 25%) exercises subset gather + floor=True cleanly
        narrow_hits, narrow_mode = store.hybrid_search(
            "neural",
            query_vec=target_vec,
            provider="ollama",
            model="m1",
            source_ids=["src-2"],
            limit=3,
            floor=True,
        )
        self.assertEqual(narrow_mode, "hybrid")
        self.assertEqual(narrow_hits[0]["unit_id"], "u145")

        # Configurable hyperparameters: semantic_weight=0.0 -> pure lexical; semantic_weight=1.0 -> pure semantic
        lex_only, lex_mode = store.hybrid_search(
            "quantum widgets",
            query_vec=target_vec,
            provider="ollama",
            model="m1",
            semantic_weight=0.0,
            limit=3,
        )
        self.assertEqual(lex_mode, "lexical")
        self.assertEqual([h["unit_id"] for h in lex_only], ["u-new"])

        sem_only, sem_mode = store.hybrid_search(
            "quantum widgets",
            query_vec=target_vec,
            provider="ollama",
            model="m1",
            semantic_weight=1.0,
            rrf_k=10,
            candidate_pool=50,
            limit=2,
        )
        self.assertEqual(sem_mode, "semantic")
        self.assertEqual(sem_only[0]["unit_id"], "u42")
        self.assertAlmostEqual(sem_only[0]["score"], 1.0, places=4)
        self.assertAlmostEqual(sem_only[0]["cosine"], 1.0, places=4)
        self.assertGreater(sem_only[1]["score"], 0.9)
        self.assertAlmostEqual(sem_only[1]["score"], sem_only[1]["cosine"], places=4)
        self.assertNotIn("u-new", [h["unit_id"] for h in sem_only])

        # Custom floor min_cos / near_margin filters out low-similarity candidates
        strict_hits, _ = store.hybrid_search(
            "neural",
            query_vec=target_vec,
            provider="ollama",
            model="m1",
            source_ids=["src-2"],
            limit=10,
            floor=True,
            min_cos=0.95,
            near_margin=0.02,
        )
        self.assertEqual([h["unit_id"] for h in strict_hits], ["u145"])

        # Pruning inactive models removes old-model while keeping m1 and bumping embeddings_epoch
        with db.transaction(actor="human", record_revision=False) as tx:
            removed = store.prune_other_models(tx, "ollama", "m1")
        self.assertEqual(removed, 1)
        self.assertGreater(db.embeddings_epoch, emb_ep_before)
        remaining_models = {
            r["model"] for r in db.conn.execute("SELECT DISTINCT model FROM embeddings").fetchall()
        }
        self.assertEqual(remaining_models, {"m1"})
        db.close()

    def test_revision_undo_and_human_conflict_detection(self) -> None:
        db = Database(":memory:")
        _seed_source(db)
        ts = now_iso()

        # Agent session S1 inserts an item
        with db.transaction(actor="agent", session_id="S1", tool="k_add", summary="add fn-1") as tx:
            tx.insert_row(
                "items",
                {"id": "fn-1", "kind": "finding", "statement": "v1", "source_id": "src-1", "owner": "agent", "origin_actor": "agent", "created_at": ts, "updated_at": ts},
                {"id": "fn-1"},
            )
        # Agent session S1 updates it to v2
        with db.transaction(actor="agent", session_id="S1", tool="k_set", summary="edit fn-1") as tx:
            tx.update_row("items", {"id": "fn-1"}, {"statement": "v2"})

        self.assertEqual(len(entity_history(db, "items", "fn-1")), 2)

        # Clean undo removes fn-1
        res = undo_session(db, ["S1"])
        self.assertEqual(len(res["undone_revisions"]), 2)
        self.assertIsNone(db.conn.execute("SELECT * FROM items WHERE id = 'fn-1'").fetchone())

        # Now session S2 inserts fn-2, then human approves fn-2 -> Undo MUST refuse with UndoConflictError!
        with db.transaction(actor="agent", session_id="S2", tool="k_add") as tx:
            tx.insert_row(
                "items",
                {"id": "fn-2", "kind": "finding", "statement": "good claim", "source_id": "src-1", "owner": "agent", "origin_actor": "agent", "created_at": ts, "updated_at": ts},
                {"id": "fn-2"},
            )
        with db.transaction(actor="human", tool="k_check") as tx:
            promote_record_to_human(tx, "items", {"id": "fn-2"})

        with self.assertRaises(UndoConflictError):
            undo_session(db, ["S2"])
        # Confirm fn-2 survived intact
        row = db.conn.execute("SELECT owner, statement FROM items WHERE id = 'fn-2'").fetchone()
        self.assertEqual((row["owner"], row["statement"]), ("human", "good claim"))
        db.close()

    def test_v1_to_v5_migration_rebuilds_tables_and_constraints(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / ".litkit" / "litkit.db"
            db_path.parent.mkdir(parents=True, exist_ok=True)
            ts = now_iso()
            # Seed a simulated v1 database with old CHECK/FK constraints and missing v5 columns
            raw = sqlite3.connect(str(db_path))
            raw.executescript(
                """
                CREATE TABLE meta_schema (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
                INSERT INTO meta_schema(version, applied_at) VALUES (1, '2025-01-01T00:00:00Z');
                CREATE TABLE studies (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, profile_json TEXT NOT NULL DEFAULT '{}', updated_at TEXT NOT NULL);
                CREATE TABLE rubrics (id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, title TEXT NOT NULL, scale_json TEXT NOT NULL DEFAULT '[]', criteria_json TEXT NOT NULL DEFAULT '[]', updated_at TEXT NOT NULL);
                CREATE TABLE notes (id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, title TEXT NOT NULL, body_md TEXT NOT NULL DEFAULT '', marks_json TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
                CREATE TABLE sources (
                  id TEXT PRIMARY KEY,
                  slug TEXT NOT NULL UNIQUE,
                  kind TEXT NOT NULL CHECK (kind IN ('paper', 'transcript', 'manuscript')),
                  resource_kind TEXT CHECK (resource_kind IS NULL OR resource_kind IN ('transcript', 'code', 'table', 'appendix')),
                  parent_source_id TEXT REFERENCES sources(id) ON DELETE SET NULL,
                  follows_source_id TEXT REFERENCES sources(id) ON DELETE SET NULL,
                  study_id TEXT REFERENCES studies(id) ON DELETE SET NULL,
                  title TEXT NOT NULL,
                  authors_json TEXT NOT NULL DEFAULT '[]',
                  year INTEGER,
                  venue TEXT NOT NULL DEFAULT '',
                  doi TEXT NOT NULL DEFAULT '',
                  pages INTEGER NOT NULL DEFAULT 0,
                  lines INTEGER NOT NULL DEFAULT 0,
                  extractor TEXT NOT NULL DEFAULT '',
                  media_hashes_json TEXT NOT NULL DEFAULT '{}',
                  owner TEXT NOT NULL CHECK (owner IN ('human', 'agent')),
                  origin_actor TEXT NOT NULL CHECK (origin_actor IN ('human', 'agent')),
                  origin_model TEXT,
                  created_at TEXT NOT NULL,
                  updated_at TEXT NOT NULL,
                  approved_at TEXT,
                  card_json TEXT,
                  card_owner TEXT CHECK (card_owner IS NULL OR card_owner IN ('human', 'agent')),
                  card_origin_actor TEXT CHECK (card_origin_actor IS NULL OR card_origin_actor IN ('human', 'agent')),
                  card_origin_model TEXT,
                  card_approved_at TEXT
                );
                CREATE TABLE reviews (
                  id TEXT PRIMARY KEY,
                  slug TEXT NOT NULL UNIQUE,
                  kind TEXT NOT NULL CHECK (kind IN ('review', 'evaluation')),
                  title TEXT NOT NULL,
                  scope_json TEXT NOT NULL DEFAULT '{}',
                  criteria_json TEXT NOT NULL DEFAULT '{}',
                  columns_json TEXT NOT NULL DEFAULT '[]',
                  questions_json TEXT NOT NULL DEFAULT '[]',
                  leads_json TEXT NOT NULL DEFAULT '[]',
                  appraisal INTEGER NOT NULL DEFAULT 0 CHECK (appraisal IN (0, 1)),
                  manuscript_source_id TEXT REFERENCES sources(id) ON DELETE SET NULL,
                  rubric_id TEXT REFERENCES rubrics(id) ON DELETE SET NULL,
                  draft_label TEXT NOT NULL DEFAULT '',
                  created_at TEXT NOT NULL,
                  updated_at TEXT NOT NULL
                );
                CREATE TABLE evaluation_findings (
                  id TEXT PRIMARY KEY,
                  review_id TEXT NOT NULL REFERENCES reviews(id) ON DELETE CASCADE,
                  category TEXT NOT NULL CHECK (category IN ('cited_claims', 'own_results', 'draft_followup')),
                  verdict_kind TEXT NOT NULL,
                  payload_json TEXT NOT NULL DEFAULT '{}',
                  ai_comment TEXT NOT NULL DEFAULT '',
                  base_sig TEXT NOT NULL,
                  owner TEXT NOT NULL CHECK (owner IN ('human', 'agent')),
                  origin_actor TEXT NOT NULL CHECK (origin_actor IN ('human', 'agent')),
                  origin_model TEXT,
                  created_at TEXT NOT NULL,
                  updated_at TEXT NOT NULL,
                  approved_at TEXT,
                  check_state TEXT NOT NULL DEFAULT 'unchecked' CHECK (check_state IN ('unchecked', 'objection', 'checked', 'rejected', 'expired')),
                  check_sig TEXT,
                  check_note TEXT
                );
                CREATE TABLE chats (
                  id TEXT PRIMARY KEY,
                  kind TEXT NOT NULL CHECK (kind IN ('reader', 'synth')),
                  source_id TEXT REFERENCES sources(id) ON DELETE CASCADE,
                  title TEXT NOT NULL DEFAULT '',
                  scope_json TEXT NOT NULL DEFAULT '{}',
                  note_id TEXT REFERENCES notes(id) ON DELETE SET NULL,
                  session_id TEXT,
                  model TEXT NOT NULL DEFAULT '',
                  saved_items_json TEXT NOT NULL DEFAULT '[]',
                  messages_json TEXT NOT NULL DEFAULT '[]',
                  created_at TEXT NOT NULL,
                  updated_at TEXT NOT NULL
                );
                """
            )
            raw.execute(
                "INSERT INTO sources(id, slug, kind, title, owner, origin_actor, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                ("ms-1", "ms-1", "manuscript", "Old Thesis", "human", "human", ts, ts),
            )
            raw.execute(
                "INSERT INTO reviews(id, slug, kind, title, manuscript_source_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
                ("rev-1", "rev-1", "evaluation", "Old Eval", "ms-1", ts, ts),
            )
            raw.commit()
            raw.close()

            db = Database(db_path)
            try:
                rev = db.conn.execute("SELECT doc_type, overall_grade, overall_comment FROM reviews WHERE id = 'rev-1'").fetchone()
                self.assertEqual(rev["doc_type"], "manuscript")
                self.assertEqual(rev["overall_grade"], "")
                self.assertEqual(rev["overall_comment"], "")

                with db.transaction(actor="human") as tx:
                    tx.insert_row(
                        "sources",
                        {
                            "id": "att-1",
                            "slug": "att-1",
                            "kind": "manuscript",
                            "resource_kind": "data",
                            "parent_source_id": "ms-1",
                            "title": "Dataset",
                            "owner": "human",
                            "origin_actor": "human",
                            "created_at": ts,
                            "updated_at": ts,
                        },
                        {"id": "att-1"},
                    )
                    tx.insert_row(
                        "evaluation_findings",
                        {
                            "id": "ef-1",
                            "review_id": "rev-1",
                            "category": "materials",
                            "verdict_kind": "note",
                            "base_sig": "sig1",
                            "owner": "human",
                            "origin_actor": "human",
                            "created_at": ts,
                            "updated_at": ts,
                        },
                        {"id": "ef-1"},
                    )
                    tx.insert_row(
                        "chats",
                        {
                            "id": "ch-ms-1",
                            "kind": "manuscript",
                            "source_id": "ms-1",
                            "title": "Manuscript Chat",
                            "created_at": ts,
                            "updated_at": ts,
                        },
                        {"id": "ch-ms-1"},
                    )
                    tx.update_row("reviews", {"id": "rev-1"}, {"doc_type": "expose", "overall_grade": "A"})
                # Deleting parent manuscript cascades to 'data' attachment via v5 ON DELETE CASCADE
                with db.transaction(actor="human") as tx:
                    tx.delete_row("sources", {"id": "ms-1"})
                self.assertIsNone(db.conn.execute("SELECT id FROM sources WHERE id = 'att-1'").fetchone())
                self.assertEqual(db.conn.execute("PRAGMA foreign_key_check").fetchall(), [])
            finally:
                db.close()

    def test_v1_working_kind_migration_and_fk_rollback(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / ".litkit" / "litkit.db"
            db_path.parent.mkdir(parents=True, exist_ok=True)
            ts = now_iso()
            raw = sqlite3.connect(str(db_path))
            raw.executescript(
                """
                CREATE TABLE meta_schema (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
                INSERT INTO meta_schema(version, applied_at) VALUES (1, '2025-01-01T00:00:00Z');
                CREATE TABLE studies (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, profile_json TEXT NOT NULL DEFAULT '{}', updated_at TEXT NOT NULL);
                CREATE TABLE sources (
                  id TEXT PRIMARY KEY,
                  slug TEXT NOT NULL UNIQUE,
                  kind TEXT NOT NULL CHECK (kind IN ('paper', 'transcript', 'working', 'manuscript')),
                  resource_kind TEXT CHECK (resource_kind IS NULL OR resource_kind IN ('transcript', 'code', 'table', 'appendix')),
                  parent_source_id TEXT REFERENCES sources(id) ON DELETE SET NULL,
                  follows_source_id TEXT REFERENCES sources(id) ON DELETE SET NULL,
                  study_id TEXT REFERENCES studies(id) ON DELETE SET NULL,
                  title TEXT NOT NULL,
                  authors_json TEXT NOT NULL DEFAULT '[]',
                  year INTEGER,
                  venue TEXT NOT NULL DEFAULT '',
                  doi TEXT NOT NULL DEFAULT '',
                  pages INTEGER NOT NULL DEFAULT 0,
                  lines INTEGER NOT NULL DEFAULT 0,
                  extractor TEXT NOT NULL DEFAULT '',
                  media_hashes_json TEXT NOT NULL DEFAULT '{}',
                  owner TEXT NOT NULL CHECK (owner IN ('human', 'agent')),
                  origin_actor TEXT NOT NULL CHECK (origin_actor IN ('human', 'agent')),
                  origin_model TEXT,
                  created_at TEXT NOT NULL,
                  updated_at TEXT NOT NULL,
                  approved_at TEXT,
                  card_json TEXT,
                  card_owner TEXT CHECK (card_owner IS NULL OR card_owner IN ('human', 'agent')),
                  card_origin_actor TEXT CHECK (card_origin_actor IS NULL OR card_origin_actor IN ('human', 'agent')),
                  card_origin_model TEXT,
                  card_approved_at TEXT
                );
                """
            )
            raw.execute(
                "INSERT INTO sources(id, slug, kind, title, owner, origin_actor, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                ("wrk-1", "wrk-1", "working", "Legacy Working Doc", "human", "human", ts, ts),
            )
            raw.commit()
            raw.close()

            db = Database(db_path)
            try:
                row = db.conn.execute("SELECT kind FROM sources WHERE id = 'wrk-1'").fetchone()
                self.assertEqual(row["kind"], "paper")
            finally:
                db.close()

            # Broken FK during migration rolls back instead of committing a corrupt schema
            bad_path = Path(tmp) / ".litkit" / "bad_fk.db"
            raw2 = sqlite3.connect(str(bad_path))
            raw2.executescript(
                """
                PRAGMA foreign_keys = OFF;
                CREATE TABLE meta_schema (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
                INSERT INTO meta_schema(version, applied_at) VALUES (1, '2025-01-01T00:00:00Z');
                CREATE TABLE studies (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, profile_json TEXT NOT NULL DEFAULT '{}', updated_at TEXT NOT NULL);
                CREATE TABLE sources (
                  id TEXT PRIMARY KEY,
                  slug TEXT NOT NULL UNIQUE,
                  kind TEXT NOT NULL CHECK (kind IN ('paper', 'transcript', 'working', 'manuscript')),
                  resource_kind TEXT CHECK (resource_kind IS NULL OR resource_kind IN ('transcript', 'code', 'table', 'appendix')),
                  parent_source_id TEXT REFERENCES sources(id) ON DELETE SET NULL,
                  follows_source_id TEXT REFERENCES sources(id) ON DELETE SET NULL,
                  study_id TEXT REFERENCES studies(id) ON DELETE SET NULL,
                  title TEXT NOT NULL,
                  authors_json TEXT NOT NULL DEFAULT '[]',
                  year INTEGER,
                  venue TEXT NOT NULL DEFAULT '',
                  doi TEXT NOT NULL DEFAULT '',
                  pages INTEGER NOT NULL DEFAULT 0,
                  lines INTEGER NOT NULL DEFAULT 0,
                  extractor TEXT NOT NULL DEFAULT '',
                  media_hashes_json TEXT NOT NULL DEFAULT '{}',
                  owner TEXT NOT NULL CHECK (owner IN ('human', 'agent')),
                  origin_actor TEXT NOT NULL CHECK (origin_actor IN ('human', 'agent')),
                  origin_model TEXT,
                  created_at TEXT NOT NULL,
                  updated_at TEXT NOT NULL,
                  approved_at TEXT,
                  card_json TEXT,
                  card_owner TEXT CHECK (card_owner IS NULL OR card_owner IN ('human', 'agent')),
                  card_origin_actor TEXT CHECK (card_origin_actor IS NULL OR card_origin_actor IN ('human', 'agent')),
                  card_origin_model TEXT,
                  card_approved_at TEXT
                );
                """
            )
            raw2.execute(
                "INSERT INTO sources(id, slug, kind, parent_source_id, title, owner, origin_actor, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                ("orphan-1", "orphan-1", "paper", "missing-parent", "Orphan", "human", "human", ts, ts),
            )
            raw2.commit()
            raw2.close()

            with self.assertRaises(RuntimeError):
                Database(bad_path)
            check_conn = sqlite3.connect(str(bad_path))
            try:
                cur_sql = check_conn.execute("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'sources'").fetchone()[0]
                self.assertIn("'working'", cur_sql)
            finally:
                check_conn.close()

    def test_search_floor_unicode_fts_embeddings_parse_guards_and_scope_reviews(self) -> None:
        from litkit import embeddings as emb_client
        from litkit.models import ScopeSpec

        # ScopeSpec accepts multi-review scopes
        spec = ScopeSpec(reviews=["rev-1", "rev-2"], collections=["Core"])
        self.assertEqual(spec.reviews, ["rev-1", "rev-2"])

        # Unicode FTS tokenization preserves Greek, Cyrillic, CJK, and Latin Extended-A
        for sample, tok in (
            ("α-helix and β-sheet folding", '"α-helix"'),
            ("Нейронная модель обучения", '"модель"'),
            ("机器学习模型", '"机器学习模型"'),
            ("Łódź naïve café", '"Łódź"'),
        ):
            q = fts_query(sample)
            self.assertIn(tok, q)

        # embeddings.parse rejects bool and non-finite floats
        for bad_body in (
            b'{"embeddings": [[true, 0.5]]}',
            b'{"embeddings": [[NaN, 0.5]]}',
            b'{"embeddings": [[Infinity, 0.5]]}',
        ):
            with self.assertRaises(ValueError):
                emb_client.parse(bad_body, 1)

        db = Database(":memory:")
        try:
            _seed_source(db, sid="src-1", slug="p1", kind="paper")
            store = EmbeddingStore(db)
            u_emb = "Embedded passage on randomized trials."
            u_unidx = "Unindexed passage mentioning α-helix and уникальность."
            with db.transaction(actor="human") as tx:
                upsert_search_unit(tx, {"unit_id": "u-emb", "unit_type": "chunk", "unit_kind": "paragraph", "source_id": "src-1", "ref_id": "b1", "text": u_emb, "embed_text": u_emb, "is_blind": True})
                upsert_search_unit(tx, {"unit_id": "u-unidx", "unit_type": "chunk", "unit_kind": "paragraph", "source_id": "src-1", "ref_id": "b2", "text": u_unidx, "embed_text": u_unidx, "is_blind": True})

            # semantic_weight=1.0 with 0 indexed vectors falls back to lexical when lexical hits exist
            fb_hits, fb_mode = store.hybrid_search(
                "α-helix",
                query_vec=np.array([1.0, 0.0, 0.0], dtype=np.float32),
                provider="ollama",
                model="m1",
                semantic_weight=1.0,
                warn_missing=False,
            )
            self.assertEqual(fb_mode, "lexical")
            self.assertEqual([h["unit_id"] for h in fb_hits], ["u-unidx"])

            # With u-emb embedded and floor=True, unindexed lexical hit u-unidx is preserved when w_lex > 0
            with db.transaction(actor="human") as tx:
                store.put(tx, "ollama", "m1", [(embed_key("ollama", "m1", "", text_hash(u_emb)), np.array([1.0, 0.0, 0.0], dtype=np.float32))])

            fl_hits, fl_mode = store.hybrid_search(
                "α-helix",
                query_vec=np.array([1.0, 0.0, 0.0], dtype=np.float32),
                provider="ollama",
                model="m1",
                floor=True,
                limit=0,
                warn_missing=False,
            )
            self.assertEqual(fl_mode, "hybrid")
            self.assertEqual(len(fl_hits), 1)  # limit=0 clamped to 1

            fl_hits2, _ = store.hybrid_search(
                "α-helix",
                query_vec=np.array([1.0, 0.0, 0.0], dtype=np.float32),
                provider="ollama",
                model="m1",
                floor=True,
                limit=5,
                warn_missing=False,
            )
            self.assertIn("u-unidx", [h["unit_id"] for h in fl_hits2])

            # Non-finite query vector rejected
            with self.assertRaises(ValueError):
                store.hybrid_search("trials", query_vec=np.array([np.nan, 0.0, 0.0], dtype=np.float32), provider="ollama", model="m1")

            # promote_record_to_human handles cascade_quote_ids=None and sets check_sig on cascaded quotes
            ts = now_iso()
            with db.transaction(actor="agent") as tx:
                tx.insert_row(
                    "quotes",
                    {"id": "q-c1", "source_id": "src-1", "text": "Verbatim quote", "owner": "agent", "origin_actor": "agent", "created_at": ts, "updated_at": ts},
                    {"id": "q-c1"},
                )
                tx.insert_row(
                    "items",
                    {"id": "fn-c1", "kind": "finding", "statement": "Finding", "source_id": "src-1", "owner": "agent", "origin_actor": "agent", "created_at": ts, "updated_at": ts},
                    {"id": "fn-c1"},
                )
            with db.transaction(actor="human") as tx:
                promote_record_to_human(tx, "items", {"id": "fn-c1"}, cascade_quote_ids=None)
                promote_record_to_human(tx, "items", {"id": "fn-c1"}, cascade_quote_ids=["q-c1"])
            qrow = db.conn.execute("SELECT owner, check_state, check_sig FROM quotes WHERE id = 'q-c1'").fetchone()
            self.assertEqual(qrow["owner"], "human")
            self.assertEqual(qrow["check_state"], "checked")
            self.assertTrue(qrow["check_sig"])
        finally:
            db.close()

    def test_fts5_insert_update_batch_delete_and_embedding_cache_and_dim_guards(self) -> None:
        from litkit import embeddings as emb_client
        from litkit.db import delete_search_units_for_source

        # embeddings.embed([]) returns empty (0, 0) float32 array without AxisError
        empty_emb = emb_client.embed([])
        self.assertEqual(empty_emb.shape, (0, 0))
        self.assertEqual(empty_emb.dtype, np.float32)

        db = Database(":memory:")
        try:
            _seed_source(db, sid="src-1", slug="p1", kind="paper")
            store = EmbeddingStore(db)

            # Insert 520 search units (> 500 chunk size), update one, then batch-delete all
            with db.transaction(actor="human", record_revision=False) as tx:
                for i in range(520):
                    txt = f"Batch unit {i} discussing verifiable retrieval."
                    upsert_search_unit(
                        tx,
                        {
                            "unit_id": f"u-{i}",
                            "unit_type": "chunk",
                            "unit_kind": "paragraph",
                            "source_id": "src-1",
                            "ref_id": f"b-{i}",
                            "text": txt,
                            "embed_text": txt,
                        },
                    )
                # Update u-0 and ensure old FTS token is replaced (not duplicated)
                upsert_search_unit(
                    tx,
                    {
                        "unit_id": "u-0",
                        "unit_type": "chunk",
                        "unit_kind": "paragraph",
                        "source_id": "src-1",
                        "ref_id": "b-0",
                        "text": "Updated unit zero with unique xylophone token.",
                        "embed_text": "Updated unit zero with unique xylophone token.",
                    },
                )
            self.assertEqual(len(fts_search(db, "xylophone")), 1)
            self.assertEqual(
                db.conn.execute("SELECT COUNT(*) FROM search_fts WHERE unit_id = 'u-0'").fetchone()[0],
                1,
            )
            with db.transaction(actor="human", record_revision=False) as tx:
                delete_search_units_for_source(tx, "src-1")
            self.assertEqual(db.conn.execute("SELECT COUNT(*) FROM search_units").fetchone()[0], 0)
            self.assertEqual(db.conn.execute("SELECT COUNT(*) FROM search_fts").fetchone()[0], 0)

            # _cache bounds memory to at most 2 models (LRU eviction across 3 indexed models)
            with db.transaction(actor="human", record_revision=False) as tx:
                for m in ("m1", "m2", "m3"):
                    store.put(tx, "ollama", m, [(f"k-{m}", np.array([1.0, 0.0, 0.0], dtype=np.float32))])
            store._load_model_matrix("ollama", "m1")
            store._load_model_matrix("ollama", "m2")
            self.assertEqual(set(store._cache), {("ollama", "m1"), ("ollama", "m2")})
            # Touch m1 so m2 becomes LRU, then load m3 -> m2 evicted, m1 and m3 retained
            store._load_model_matrix("ollama", "m1")
            store._load_model_matrix("ollama", "m3")
            self.assertEqual(set(store._cache), {("ollama", "m1"), ("ollama", "m3")})

            # Mixed dims in embeddings table detected by put() (SELECT DISTINCT dim) AND _load_model_matrix()
            ts = now_iso()
            with db.transaction(actor="human", record_revision=False) as tx:
                tx.conn.execute(
                    "INSERT INTO embeddings(key, provider, model, dim, vec, created_at) VALUES (?, ?, ?, ?, ?, ?)",
                    ("k-mix-a", "ollama", "mix-m", 3, np.array([1.0, 0.0, 0.0], dtype="<f4").tobytes(), ts),
                )
                tx.conn.execute(
                    "INSERT INTO embeddings(key, provider, model, dim, vec, created_at) VALUES (?, ?, ?, ?, ?, ?)",
                    ("k-mix-b", "ollama", "mix-m", 4, np.array([1.0, 0.0, 0.0, 0.0], dtype="<f4").tobytes(), ts),
                )
                tx.touched_tables.add("embeddings")
            with self.assertRaisesRegex(ValueError, "dimension mismatch"):
                with db.transaction(actor="human", record_revision=False) as tx:
                    store.put(tx, "ollama", "mix-m", [("k-mix-c", np.array([1.0, 0.0, 0.0], dtype=np.float32))])
            with self.assertRaisesRegex(ValueError, "mixed embedding dimensions"):
                store._load_model_matrix("ollama", "mix-m")

            # replace_dim_mismatch=True clears all mismatched rows cleanly
            with db.transaction(actor="human", record_revision=False) as tx:
                store.put(
                    tx,
                    "ollama",
                    "mix-m",
                    [("k-mix-c", np.array([1.0, 0.0, 0.0], dtype=np.float32))],
                    replace_dim_mismatch=True,
                )
            dims = {r["dim"] for r in db.conn.execute("SELECT DISTINCT dim FROM embeddings WHERE model = 'mix-m'").fetchall()}
            self.assertEqual(dims, {3})
        finally:
            db.close()

    def test_db_guards_revisions_search_migrations_and_entity_regressions(self) -> None:
        from types import SimpleNamespace

        from litkit import docling_md
        from litkit.db.search_store import format_source_search_fields
        from litkit.models import CheckInfo, KnowledgeItem, RQCoverage

        # DB-3: format_source_search_fields includes SourceCard.main_result in display_text and embed_text
        disp, emb = format_source_search_fields(
            {"title": "Study", "slug": "s1", "card": {"summary": "Short summary.", "main_result": "Recall rose 18%."}}
        )
        self.assertIn("Recall rose 18%.", disp)
        self.assertIn("Recall rose 18%.", emb)

        # DB-4: docling_md._line safely handles KeyValueItem/FormItem lacking .text
        kv = SimpleNamespace(label="key_value_region", graph=SimpleNamespace(cells=[
            SimpleNamespace(text="Sample:"), SimpleNamespace(text="  "), SimpleNamespace(text=None), SimpleNamespace(text="N = 40"),
        ]))
        self.assertEqual(docling_md._line(kv), "Sample: N = 40")
        self.assertEqual(docling_md._line(SimpleNamespace(label="form", graph=None)), "")
        self.assertEqual(docling_md._line(SimpleNamespace(label="paragraph", text=123)), "")

        # DB-10: RQCoverage.quote_ids and KnowledgeItem.model_type
        prov = new_provenance("human")
        chk = CheckInfo()
        cov = RQCoverage(source_id="src-1", rq_id="rq-1", coverage="addressed", quote_ids=["q-1"], provenance=prov, check=chk)
        self.assertEqual(cov.quote_ids, ["q-1"])
        self.assertEqual(RQCoverage(source_id="src-1", rq_id="rq-1", coverage="addressed", provenance=prov, check=chk).quote_ids, [])
        item = KnowledgeItem(id="mo-1", kind="model", statement="M", model_type="explanation", provenance=prov, check=chk)
        self.assertEqual(item.model_type, "explanation")
        self.assertEqual(KnowledgeItem(id="fn-1", kind="finding", statement="F", provenance=prov, check=chk).model_type, "")
        with self.assertRaises(ValidationError):
            KnowledgeItem(id="mo-2", kind="model", statement="M", model_type="invalid", provenance=prov, check=chk)  # type: ignore[arg-type]

        db = Database(":memory:")
        try:
            _seed_source(db, sid="src-1", slug="p1", kind="paper")
            ts = now_iso()

            # DB-6: require_write_permission enforces authority on raw sqlite3.Row objects
            with db.transaction(actor="human") as tx:
                tx.insert_row("items", {"id": "fn-h", "kind": "finding", "statement": "H", "source_id": "src-1", "owner": "human", "origin_actor": "human", "created_at": ts, "updated_at": ts}, {"id": "fn-h"})
                tx.insert_row("items", {"id": "fn-r", "kind": "finding", "statement": "R", "source_id": "src-1", "owner": "agent", "origin_actor": "agent", "check_state": "rejected", "created_at": ts, "updated_at": ts}, {"id": "fn-r"})
                tx.insert_row("items", {"id": "fn-x", "kind": "finding", "statement": "X", "source_id": "src-1", "owner": "agent", "origin_actor": "agent", "retracted": 1, "created_at": ts, "updated_at": ts}, {"id": "fn-x"})
            for iid in ("fn-h", "fn-r", "fn-x"):
                raw_row = db.conn.execute("SELECT * FROM items WHERE id = ?", (iid,)).fetchone()
                self.assertIsInstance(raw_row, sqlite3.Row)
                with self.assertRaises(AuthorityError, msg=iid):
                    require_write_permission(raw_row, "agent", entity=iid)

            # DB-1: source_rq_coverage locks backing quotes and blocks Undo of quote-creating session
            with db.transaction(actor="human") as tx:
                tx.insert_row("items", {"id": "rq-1", "kind": "question", "statement": "RQ?", "owner": "human", "origin_actor": "human", "created_at": ts, "updated_at": ts}, {"id": "rq-1"})
            with db.transaction(actor="agent", session_id="S-q") as tx:
                tx.insert_row("quotes", {"id": "q-cov", "source_id": "src-1", "text": "Evidence for RQ.", "owner": "agent", "origin_actor": "agent", "created_at": ts, "updated_at": ts}, {"id": "q-cov"})
            with db.transaction(actor="human") as tx:
                tx.insert_row(
                    "source_rq_coverage",
                    {"source_id": "src-1", "rq_id": "rq-1", "coverage": "addressed", "quote_ids_json": '["q-cov"]', "owner": "human", "origin_actor": "human", "created_at": ts, "updated_at": ts, "approved_at": ts, "check_state": "checked"},
                    {"source_id": "src-1", "rq_id": "rq-1"},
                )
            with self.assertRaises(AuthorityError):
                require_quote_writable(db.conn, "q-cov", "agent")
            with self.assertRaises(UndoConflictError):
                undo_session(db, ["S-q"])
            self.assertIsNotNone(db.conn.execute("SELECT 1 FROM quotes WHERE id = 'q-cov'").fetchone())

            # DB-8: _relabel_appraisals recomputes check_sig for checked/rejected quotes (standalone and split),
            # while preserving stale check_sig so already-expired quotes are not silently un-expired
            sig_alone = canonical_digest({"source_id": "src-1", "text": "Small sample.", "label": "appraisal/methods"})
            sig_split = canonical_digest({"source_id": "src-1", "text": "Effect d = 0.3.", "label": "appraisal/bias"})
            with db.transaction(actor="human", record_revision=False) as tx:
                tx.insert_row(
                    "quotes",
                    {"id": "q-alone", "source_id": "src-1", "text": "Small sample.", "label": "appraisal/methods", "owner": "human", "origin_actor": "human", "check_state": "checked", "check_sig": sig_alone, "created_at": ts, "updated_at": ts},
                    {"id": "q-alone"},
                )
                tx.insert_row(
                    "quotes",
                    {"id": "q-stale", "source_id": "src-1", "text": "Outdated sample.", "label": "appraisal/methods", "owner": "human", "origin_actor": "human", "check_state": "checked", "check_sig": "stale-old-sig", "created_at": ts, "updated_at": ts},
                    {"id": "q-stale"},
                )
                tx.insert_row(
                    "quotes",
                    {"id": "q-split", "source_id": "src-1", "text": "Effect d = 0.3.", "label": "appraisal/bias", "owner": "human", "origin_actor": "human", "check_state": "rejected", "check_sig": sig_split, "created_at": ts, "updated_at": ts},
                    {"id": "q-split"},
                )
                tx.insert_row("item_quotes", {"item_id": "fn-h", "quote_id": "q-split", "position": 0}, {"item_id": "fn-h", "quote_id": "q-split"})
            db._relabel_appraisals()
            alone = db.conn.execute("SELECT label, check_sig FROM quotes WHERE id = 'q-alone'").fetchone()
            self.assertEqual(alone["label"], "critique")
            self.assertEqual(alone["check_sig"], canonical_digest({"source_id": "src-1", "text": "Small sample.", "label": "critique"}))
            stale = db.conn.execute("SELECT label, check_sig FROM quotes WHERE id = 'q-stale'").fetchone()
            self.assertEqual(stale["label"], "critique")
            self.assertEqual(stale["check_sig"], "stale-old-sig")
            orig = db.conn.execute("SELECT label, check_sig FROM quotes WHERE id = 'q-split'").fetchone()
            self.assertEqual(orig["label"], "")
            self.assertEqual(orig["check_sig"], canonical_digest({"source_id": "src-1", "text": "Effect d = 0.3.", "label": ""}))
            split_copy = db.conn.execute("SELECT label, check_sig FROM quotes WHERE text = 'Effect d = 0.3.' AND id != 'q-split'").fetchone()
            self.assertIsNotNone(split_copy)
            self.assertEqual(split_copy["label"], "critique")
            self.assertEqual(split_copy["check_sig"], canonical_digest({"source_id": "src-1", "text": "Effect d = 0.3.", "label": "critique"}))

            # Outer transaction with record_revision=False still flushes post-force deltas on exit
            with db.transaction(actor="agent", session_id="S-force", record_revision=False) as tx:
                tx.insert_row("items", {"id": "fn-f1", "kind": "finding", "statement": "F1", "source_id": "src-1", "owner": "agent", "origin_actor": "agent", "created_at": ts, "updated_at": ts}, {"id": "fn-f1"})
                tx.flush_revision(force=True)
                tx.update_row("items", {"id": "fn-f1"}, {"statement": "F1 updated"})
            frev = db.conn.execute("SELECT deltas_json FROM revisions WHERE session_id = 'S-force'").fetchone()
            self.assertIsNotNone(frev)
            self.assertEqual([(d["op"], d["pk"]["id"]) for d in json.loads(frev["deltas_json"])], [("insert", "fn-f1"), ("update", "fn-f1")])

            # DB-9: nested transaction with flush_revision() does not duplicate deltas into parent revision
            with db.transaction(actor="agent", session_id="S-nest") as outer_tx:
                outer_tx.insert_row("items", {"id": "fn-out", "kind": "finding", "statement": "Outer", "source_id": "src-1", "owner": "agent", "origin_actor": "agent", "created_at": ts, "updated_at": ts}, {"id": "fn-out"})
                with db.transaction(actor="agent", session_id="S-nest") as inner_tx:
                    inner_tx.insert_row("items", {"id": "fn-in", "kind": "finding", "statement": "Inner v1", "source_id": "src-1", "owner": "agent", "origin_actor": "agent", "created_at": ts, "updated_at": ts}, {"id": "fn-in"})
                    inner_tx.flush_revision()
                    inner_tx.update_row("items", {"id": "fn-in"}, {"statement": "Inner v2"})
            revs = db.conn.execute("SELECT rev_id, deltas_json FROM revisions WHERE session_id = 'S-nest' ORDER BY rev_id ASC").fetchall()
            self.assertEqual(len(revs), 2)
            inner_deltas = json.loads(revs[0]["deltas_json"])
            outer_deltas = json.loads(revs[1]["deltas_json"])
            self.assertEqual([(d["op"], d["pk"]["id"]) for d in inner_deltas], [("insert", "fn-in"), ("update", "fn-in")])
            self.assertEqual([(d["op"], d["pk"]["id"]) for d in outer_deltas], [("insert", "fn-out")])
        finally:
            db.close()

    def test_embedding_store_no_lock_order_inversion(self) -> None:
        db = Database(":memory:")
        try:
            store = EmbeddingStore(db)
            eh = text_hash("lock ordering sample")
            ek = embed_key("ollama", "m1", "", eh)
            with db.transaction(actor="human", record_revision=False) as tx:
                store.put(tx, "ollama", "m1", [(ek, np.array([1.0, 0.0, 0.0], dtype=np.float32))])
            store.put_manuscript_matrix(("ms-1", "ollama", "m1", "", "h"), np.zeros((1, 3), dtype=np.float32))

            for label, fn in (
                ("_load_model_matrix", lambda: store._load_model_matrix("ollama", "m1")),
                ("_resolve_mat_rows", lambda: store._resolve_mat_rows("ollama", "m1", "", [eh])),
            ):
                # Force a cache miss so the worker must query SQLite under db._lock
                with store._cache_lock:
                    store._cache.clear()
                    store._ehash_cache.clear()
                started = threading.Event()
                errors: list[BaseException] = []

                def _worker(target=fn, ev=started, errs=errors) -> None:
                    ev.set()
                    try:
                        target()
                    except BaseException as exc:  # pragma: no cover
                        errs.append(exc)

                with db._lock:
                    t = threading.Thread(target=_worker, daemon=True)
                    t.start()
                    started.wait(timeout=2.0)
                    time.sleep(0.05)
                    # While holding db._lock, acquiring _cache_lock and evicting manuscript must NOT deadlock
                    got_cache_lock = store._cache_lock.acquire(timeout=0.5)
                    if got_cache_lock:
                        store._cache_lock.release()
                    if got_cache_lock:
                        store.evict_manuscript("ms-1")
                t.join(timeout=2.0)
                self.assertFalse(t.is_alive(), f"{label} thread hung")
                self.assertEqual(errors, [])
                self.assertTrue(
                    got_cache_lock,
                    f"AB-BA lock inversion: {label} held _cache_lock while waiting for db._lock",
                )
        finally:
            db.close()

    def test_embedding_store_in_tx_visibility_and_no_rollback_poisoning(self) -> None:
        db = Database(":memory:")
        try:
            _seed_source(db, sid="src-1", slug="p1", kind="paper")
            store = EmbeddingStore(db)
            txt1 = "Committed baseline embedding unit."
            txt2 = "Uncommitted rolled-back embedding unit."
            eh1, eh2 = text_hash(txt1), text_hash(txt2)
            k1 = embed_key("ollama", "m1", "", eh1)
            k2 = embed_key("ollama", "m1", "", eh2)
            v1 = np.array([1.0, 0.0, 0.0], dtype=np.float32)
            v2 = np.array([0.0, 1.0, 0.0], dtype=np.float32)

            self.assertFalse(db.in_transaction)
            with db.transaction(actor="human", record_revision=False) as tx:
                self.assertTrue(db.in_transaction)
                other_sees_tx: list[bool] = []
                t = threading.Thread(target=lambda: other_sees_tx.append(db.in_transaction))
                t.start()
                t.join(timeout=2.0)
                self.assertEqual(other_sees_tx, [False])
                upsert_search_unit(
                    tx,
                    {"unit_id": "u1", "unit_type": "chunk", "unit_kind": "paragraph", "source_id": "src-1", "ref_id": "b1", "text": txt1, "embed_text": txt1, "is_blind": True},
                )
                store.put(tx, "ollama", "m1", [(k1, v1)])
            self.assertFalse(db.in_transaction)

            # Warm caches with committed k1
            self.assertEqual(store.count_indexed("ollama", "m1", "", [eh1, eh2]), 1)

            # Inside a tx that puts k2 and rolls back:
            # 1) in-tx read must immediately see k2 (not stale cached matrix/ehash_cache)
            # 2) post-rollback read must NOT see phantom k2
            class _Abort(RuntimeError):
                pass

            with self.assertRaises(_Abort):
                with db.transaction(actor="human", record_revision=False) as tx:
                    self.assertTrue(db.in_transaction)
                    store.put(tx, "ollama", "m1", [(k2, v2)])
                    vecs, missing = store.get_vectors("ollama", "m1", [k1, k2])
                    self.assertEqual(missing, [])
                    self.assertIsNotNone(vecs)
                    self.assertEqual(store.count_indexed("ollama", "m1", "", [eh1, eh2]), 2)
                    raise _Abort()

            self.assertFalse(db.in_transaction)
            _, missing_after = store.get_vectors("ollama", "m1", [k1, k2])
            self.assertEqual(missing_after, [k2])
            self.assertEqual(store.count_indexed("ollama", "m1", "", [eh1, eh2]), 1)
        finally:
            db.close()

    def test_nested_transaction_revision_dedup_identity_and_listener_rev_id(self) -> None:
        db = Database(":memory:")
        try:
            ts = now_iso()
            events: list[tuple[int, set[str]]] = []
            db.add_commit_listener(lambda rid, tables: events.append((rid, set(tables))))

            # (a) Inner tx calling flush_revision() must not duplicate its deltas into outer revision
            with db.transaction(actor="human", summary="outer-a") as outer_tx:
                with db.transaction(actor="human", summary="inner-a") as inner_tx:
                    inner_tx.insert_row(
                        "studies",
                        {"id": "st-1", "name": "Study 1", "updated_at": ts},
                        {"id": "st-1"},
                    )
                    flushed_id = inner_tx.flush_revision()
                    self.assertIsNotNone(flushed_id)
                    inner_tx.insert_row(
                        "studies",
                        {"id": "st-2", "name": "Study 2", "updated_at": ts},
                        {"id": "st-2"},
                    )
                outer_tx.insert_row(
                    "studies",
                    {"id": "st-3", "name": "Study 3", "updated_at": ts},
                    {"id": "st-3"},
                )

            revs_a = db.conn.execute("SELECT rev_id, actor, session_id, summary, deltas_json FROM revisions ORDER BY rev_id").fetchall()
            self.assertEqual(len(revs_a), 2)
            all_st1_revs = [r["rev_id"] for r in revs_a if "st-1" in r["deltas_json"]]
            all_st2_revs = [r["rev_id"] for r in revs_a if "st-2" in r["deltas_json"]]
            all_st3_revs = [r["rev_id"] for r in revs_a if "st-3" in r["deltas_json"]]
            self.assertEqual(all_st1_revs, [flushed_id])
            self.assertEqual(all_st2_revs, [flushed_id])
            self.assertEqual(len(all_st3_revs), 1)
            self.assertNotEqual(all_st3_revs[0], flushed_id)

            # (b) Inner tx with different (actor, session_id) must flush separately, not be misattributed to outer
            with db.transaction(actor="human", session_id=None, summary="outer-human") as outer_tx:
                outer_tx.insert_row(
                    "studies",
                    {"id": "st-h", "name": "Human Study", "updated_at": ts},
                    {"id": "st-h"},
                )
                with db.transaction(actor="agent", session_id="ses-agent", summary="inner-agent") as inner_tx:
                    inner_tx.insert_row(
                        "studies",
                        {"id": "st-a", "name": "Agent Study", "updated_at": ts},
                        {"id": "st-a"},
                    )
            agent_revs = [
                r for r in db.conn.execute("SELECT actor, session_id, deltas_json FROM revisions").fetchall()
                if "st-a" in r["deltas_json"]
            ]
            self.assertEqual(len(agent_revs), 1)
            self.assertEqual(agent_revs[0]["actor"], "agent")
            self.assertEqual(agent_revs[0]["session_id"], "ses-agent")
            human_revs = [
                r for r in db.conn.execute("SELECT actor, session_id, deltas_json FROM revisions").fetchall()
                if "st-h" in r["deltas_json"]
            ]
            self.assertEqual(len(human_revs), 1)
            self.assertNotIn("st-a", human_revs[0]["deltas_json"])

            # (c) Outer record_revision=False + inner record_revision=True delivers real flushed rev_id to listener
            events.clear()
            with db.transaction(actor="human", record_revision=False):
                with db.transaction(actor="agent", session_id="ses-c", record_revision=True) as inner_tx:
                    inner_tx.insert_row(
                        "studies",
                        {"id": "st-c1", "name": "Inner C1", "updated_at": ts},
                        {"id": "st-c1"},
                    )
                # A second inner tx that flushes and rolls back must not advance the reported rev_id
                try:
                    with db.transaction(actor="agent", session_id="ses-c2", record_revision=True) as bad_tx:
                        bad_tx.insert_row(
                            "studies",
                            {"id": "st-c2", "name": "Inner C2", "updated_at": ts},
                            {"id": "st-c2"},
                        )
                        bad_tx.flush_revision()
                        raise RuntimeError("abort inner")
                except RuntimeError:
                    pass

            max_committed_rev = db.conn.execute("SELECT MAX(rev_id) FROM revisions").fetchone()[0]
            self.assertEqual(len(events), 1)
            self.assertEqual(events[0][0], max_committed_rev)
            self.assertGreater(events[0][0], 0)
        finally:
            db.close()

    def test_float32_norm_overflow_underflow_and_zero_vector(self) -> None:
        db = Database(":memory:")
        try:
            _seed_source(db, sid="src-1", slug="p1", kind="paper")
            store = EmbeddingStore(db)
            t_big = "Large magnitude vector passage."
            t_tiny = "Tiny magnitude vector passage."
            t_zero = "Zero vector passage."
            k_big = embed_key("ollama", "m1", "", text_hash(t_big))
            k_tiny = embed_key("ollama", "m1", "", text_hash(t_tiny))
            k_zero = embed_key("ollama", "m1", "", text_hash(t_zero))
            v_big = np.array([1e20, 1e20], dtype=np.float32)
            v_tiny = np.array([1e-25, 1e-25], dtype=np.float32)
            v_zero = np.array([0.0, 0.0], dtype=np.float32)

            with db.transaction(actor="human", record_revision=False) as tx:
                for uid, txt in (("u-big", t_big), ("u-tiny", t_tiny), ("u-zero", t_zero)):
                    upsert_search_unit(
                        tx,
                        {"unit_id": uid, "unit_type": "chunk", "unit_kind": "paragraph", "source_id": "src-1", "ref_id": uid, "text": txt, "embed_text": txt, "is_blind": True},
                    )
                store.put(tx, "ollama", "m1", [(k_big, v_big), (k_tiny, v_tiny), (k_zero, v_zero)])

            mat, missing = store.get_vectors("ollama", "m1", [k_big, k_tiny, k_zero])
            self.assertEqual(missing, [])
            assert mat is not None
            self.assertAlmostEqual(float(np.linalg.norm(mat[0].astype(np.float64))), 1.0, places=5)
            self.assertAlmostEqual(float(np.linalg.norm(mat[1].astype(np.float64))), 1.0, places=5)
            self.assertTrue(np.all(np.isfinite(mat[2])))
            self.assertEqual(float(np.linalg.norm(mat[2])), 0.0)

            hits_big, _ = store.hybrid_search(
                "passage",
                query_vec=v_big,
                provider="ollama",
                model="m1",
                semantic_weight=1.0,
                limit=3,
            )
            self.assertAlmostEqual(hits_big[0]["cosine"], 1.0, places=4)

            hits_tiny, _ = store.hybrid_search(
                "passage",
                query_vec=v_tiny,
                provider="ollama",
                model="m1",
                semantic_weight=1.0,
                limit=3,
            )
            self.assertAlmostEqual(hits_tiny[0]["cosine"], 1.0, places=4)

            hits_zero, _ = store.hybrid_search(
                "passage",
                query_vec=v_zero,
                provider="ollama",
                model="m1",
                semantic_weight=1.0,
                limit=3,
            )
            self.assertEqual(len(hits_zero), 3)
            self.assertTrue(all(math.isfinite(h["cosine"]) and h["cosine"] == 0.0 for h in hits_zero))
        finally:
            db.close()

    def test_require_quote_writable_covers_rq_coverage_and_rejected_retracted(self) -> None:
        db = Database(":memory:")
        try:
            _seed_source(db)
            ts = now_iso()

            def _add_quote(qid: str) -> None:
                with db.transaction(actor="agent", record_revision=False) as tx:
                    tx.insert_row(
                        "quotes",
                        {"id": qid, "source_id": "src-1", "text": f"Passage {qid}", "owner": "agent", "origin_actor": "agent", "created_at": ts, "updated_at": ts},
                        {"id": qid},
                    )

            for i in range(1, 11):
                _add_quote(f"q-{i}")

            with db.transaction(actor="human", record_revision=False) as tx:
                # RQ for source_rq_coverage & compare tables
                tx.insert_row(
                    "items",
                    {"id": "rq-1", "kind": "question", "statement": "RQ 1?", "owner": "agent", "origin_actor": "agent", "created_at": ts, "updated_at": ts},
                    {"id": "rq-1"},
                )
                tx.insert_row(
                    "items",
                    {"id": "rq-2", "kind": "question", "statement": "RQ 2?", "owner": "agent", "origin_actor": "agent", "created_at": ts, "updated_at": ts},
                    {"id": "rq-2"},
                )
                # q-1: human-owned source_rq_coverage
                tx.insert_row(
                    "source_rq_coverage",
                    {"source_id": "src-1", "rq_id": "rq-1", "coverage": "addressed", "quote_ids_json": '["q-1"]', "owner": "human", "origin_actor": "human", "created_at": ts, "updated_at": ts, "approved_at": ts, "check_state": "checked"},
                    {"source_id": "src-1", "rq_id": "rq-1"},
                )
                # q-2: agent-owned but rejected source_rq_coverage
                tx.insert_row(
                    "source_rq_coverage",
                    {"source_id": "src-1", "rq_id": "rq-2", "coverage": "addressed", "quote_ids_json": '["q-2"]', "owner": "agent", "origin_actor": "agent", "created_at": ts, "updated_at": ts, "check_state": "rejected"},
                    {"source_id": "src-1", "rq_id": "rq-2"},
                )
                # q-3: agent-owned rejected item
                tx.insert_row(
                    "items",
                    {"id": "fn-rej", "kind": "finding", "statement": "Rejected", "source_id": "src-1", "owner": "agent", "origin_actor": "agent", "created_at": ts, "updated_at": ts, "check_state": "rejected"},
                    {"id": "fn-rej"},
                )
                tx.insert_row("item_quotes", {"item_id": "fn-rej", "quote_id": "q-3", "position": 0}, {"item_id": "fn-rej", "quote_id": "q-3"})
                # q-4: agent-owned retracted item
                tx.insert_row(
                    "items",
                    {"id": "fn-ret", "kind": "finding", "statement": "Retracted", "source_id": "src-1", "owner": "agent", "origin_actor": "agent", "created_at": ts, "updated_at": ts, "retracted": 1},
                    {"id": "fn-ret"},
                )
                tx.insert_row("item_quotes", {"item_id": "fn-ret", "quote_id": "q-4", "position": 0}, {"item_id": "fn-ret", "quote_id": "q-4"})
                # q-5: agent-owned rejected source_profile_fields
                tx.insert_row(
                    "source_profile_fields",
                    {"source_id": "src-1", "field": "design", "value": "RCT", "quote_id": "q-5", "owner": "agent", "origin_actor": "agent", "created_at": ts, "updated_at": ts, "check_state": "rejected"},
                    {"source_id": "src-1", "field": "design"},
                )
                # q-6: agent-owned rejected source_types
                tx.insert_row(
                    "source_types",
                    {"source_id": "src-1", "label": "survey", "quote_id": "q-6", "owner": "agent", "origin_actor": "agent", "created_at": ts, "updated_at": ts, "check_state": "rejected"},
                    {"source_id": "src-1", "label": "survey"},
                )
                # q-7: agent-owned rejected source_paper_rqs
                tx.insert_row(
                    "source_paper_rqs",
                    {"id": "prq-1", "source_id": "src-1", "question": "Paper RQ?", "quote_id": "q-7", "owner": "agent", "origin_actor": "agent", "created_at": ts, "updated_at": ts, "check_state": "rejected"},
                    {"id": "prq-1"},
                )
                # q-8: agent-owned rejected compare_cells
                tx.insert_row(
                    "methods",
                    {"id": "m-ag", "name": "Method A", "owner": "agent", "origin_actor": "agent", "created_at": ts, "updated_at": ts},
                    {"id": "m-ag"},
                )
                tx.insert_row("method_quotes", {"method_id": "m-ag", "quote_id": "q-10", "removed": 0}, {"method_id": "m-ag", "quote_id": "q-10"})
                tx.insert_row(
                    "compare_rows",
                    {"id": "cr-1", "rq_id": "rq-1", "method_id": "m-ag", "owner": "agent", "origin_actor": "agent", "created_at": ts, "updated_at": ts},
                    {"id": "cr-1"},
                )
                tx.insert_row(
                    "compare_columns",
                    {"id": "cc-1", "rq_id": "rq-1", "type": "method", "name": "Fast", "owner": "agent", "origin_actor": "agent", "created_at": ts, "updated_at": ts},
                    {"id": "cc-1"},
                )
                tx.insert_row(
                    "compare_cells",
                    {"row_id": "cr-1", "column_id": "cc-1", "value": "yes", "owner": "agent", "origin_actor": "agent", "created_at": ts, "updated_at": ts, "check_state": "rejected"},
                    {"row_id": "cr-1", "column_id": "cc-1"},
                )
                tx.insert_row(
                    "compare_evidence",
                    {"id": "ce-1", "row_id": "cr-1", "column_id": "cc-1", "quote_id": "q-8"},
                    {"id": "ce-1"},
                )
                # q-9: agent-owned rejected code_assignments
                tx.insert_row(
                    "codebooks",
                    {"id": "cb-1", "slug": "cb-1", "title": "CB", "created_at": ts, "updated_at": ts},
                    {"id": "cb-1"},
                )
                tx.insert_row(
                    "code_nodes",
                    {"id": "cn-1", "codebook_id": "cb-1", "name": "Theme", "owner": "agent", "origin_actor": "agent", "created_at": ts, "updated_at": ts},
                    {"id": "cn-1"},
                )
                tx.insert_row(
                    "code_assignments",
                    {"code_id": "cn-1", "quote_id": "q-9", "owner": "agent", "origin_actor": "agent", "created_at": ts, "updated_at": ts, "check_state": "rejected"},
                    {"code_id": "cn-1", "quote_id": "q-9"},
                )

            for protected_qid in (f"q-{i}" for i in range(1, 10)):
                with self.assertRaises(AuthorityError, msg=f"{protected_qid} should be blocked for agent"):
                    require_quote_writable(db.conn, protected_qid, "agent")

            # q-10 is only referenced by an agent-owned method -> writable by agent
            require_quote_writable(db.conn, "q-10", "agent")
        finally:
            db.close()

    def test_forbid_user_keys_card_keys_mapping_tuple_and_non_finite_floats(self) -> None:
        for key in ("card_owner", "card_origin_actor", "card_origin_model", "card_approved_at"):
            with self.assertRaises(ValueError, msg=f"should reject {key}"):
                forbid_user_keys({key: "human"})
            with self.assertRaises(ValueError, msg=f"should reject uppercase {key}"):
                forbid_user_keys({"nested": [{key.upper(): "human"}]})

        # Recurses into Mapping (MappingProxyType) and tuple
        with self.assertRaises(ValueError):
            forbid_user_keys(MappingProxyType({"a": (MappingProxyType({"owner": "human"}),)}))
        with self.assertRaises(ValueError):
            forbid_user_keys(({"nested": ("ok", {"check_state": "checked"})},))

        # Rejects non-finite floats recursively
        for bad_float in (math.nan, math.inf, -math.inf):
            with self.assertRaises(ValueError):
                forbid_user_keys({"score": bad_float})
            with self.assertRaises(ValueError):
                forbid_user_keys(MappingProxyType({"vals": (1.0, [bad_float])}))

        # Valid nested Mapping/tuple/finite floats pass
        forbid_user_keys(MappingProxyType({"title": "ok", "vals": (1, 2.5, True, {"k": "v"})}))

    def test_promote_to_human_preserves_existing_approved_at(self) -> None:
        p = new_provenance("agent", "openai/gpt-5", ts="2026-01-01T00:00:00Z")
        p_first = promote_to_human(p, ts="2026-01-02T00:00:00Z")
        self.assertEqual(p_first.approved_at, "2026-01-02T00:00:00Z")
        self.assertEqual(p_first.updated_at, "2026-01-02T00:00:00Z")

        p_second = promote_to_human(p_first, ts="2026-01-05T00:00:00Z")
        self.assertEqual(p_second.approved_at, "2026-01-02T00:00:00Z")
        self.assertEqual(p_second.updated_at, "2026-01-05T00:00:00Z")
        self.assertEqual(p_second.origin_actor, "agent")
        self.assertEqual(p_second.origin_model, "openai/gpt-5")

    def test_require_quote_writable_blocks_removed_method_quote_and_sole_delete_targets(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        db = Database(Path(tmp.name) / "test.db")
        try:
            ts = "2026-01-01T00:00:00Z"
            with db.transaction(actor="human") as tx:
                tx.insert_row(
                    "sources",
                    {"id": "src-1", "slug": "p1", "kind": "paper", "title": "P1", "owner": "human", "origin_actor": "human", "created_at": ts, "updated_at": ts},
                    {"id": "src-1"},
                )
                for qid in ("q-rem", "q-sole-fn", "q-sole-ce", "q-multi-1", "q-multi-2", "q-na"):
                    tx.insert_row(
                        "quotes",
                        {"id": qid, "source_id": "src-1", "text": qid, "owner": "agent", "origin_actor": "agent", "created_at": ts, "updated_at": ts},
                        {"id": qid},
                    )
                tx.insert_row(
                    "methods",
                    {"id": "m-ag", "name": "M", "owner": "agent", "origin_actor": "agent", "created_at": ts, "updated_at": ts},
                    {"id": "m-ag"},
                )
                tx.insert_row("method_quotes", {"method_id": "m-ag", "quote_id": "q-rem", "removed": 1}, {"method_id": "m-ag", "quote_id": "q-rem"})

                # Agent finding with sole quote vs two quotes
                tx.insert_row(
                    "items",
                    {"id": "fn-sole", "kind": "finding", "statement": "S", "source_id": "src-1", "owner": "agent", "origin_actor": "agent", "created_at": ts, "updated_at": ts},
                    {"id": "fn-sole"},
                )
                tx.insert_row("item_quotes", {"item_id": "fn-sole", "quote_id": "q-sole-fn", "position": 0}, {"item_id": "fn-sole", "quote_id": "q-sole-fn"})
                tx.insert_row(
                    "items",
                    {"id": "fn-multi", "kind": "finding", "statement": "M", "source_id": "src-1", "owner": "agent", "origin_actor": "agent", "created_at": ts, "updated_at": ts},
                    {"id": "fn-multi"},
                )
                tx.insert_row("item_quotes", {"item_id": "fn-multi", "quote_id": "q-multi-1", "position": 0}, {"item_id": "fn-multi", "quote_id": "q-multi-1"})
                tx.insert_row("item_quotes", {"item_id": "fn-multi", "quote_id": "q-multi-2", "position": 1}, {"item_id": "fn-multi", "quote_id": "q-multi-2"})

                # Agent compare_cell (non-not_addressed vs not_addressed)
                tx.insert_row(
                    "items",
                    {"id": "rq-1", "kind": "question", "statement": "Q?", "owner": "human", "origin_actor": "human", "created_at": ts, "updated_at": ts},
                    {"id": "rq-1"},
                )
                tx.insert_row(
                    "compare_rows",
                    {"id": "cr-1", "rq_id": "rq-1", "method_id": "m-ag", "owner": "agent", "origin_actor": "agent", "created_at": ts, "updated_at": ts},
                    {"id": "cr-1"},
                )
                tx.insert_row(
                    "compare_columns",
                    {"id": "cc-1", "rq_id": "rq-1", "type": "method", "name": "Fast", "owner": "agent", "origin_actor": "agent", "created_at": ts, "updated_at": ts},
                    {"id": "cc-1"},
                )
                tx.insert_row(
                    "compare_columns",
                    {"id": "cc-2", "rq_id": "rq-1", "type": "method", "name": "NA", "owner": "agent", "origin_actor": "agent", "created_at": ts, "updated_at": ts},
                    {"id": "cc-2"},
                )
                tx.insert_row(
                    "compare_cells",
                    {"row_id": "cr-1", "column_id": "cc-1", "value": "yes", "owner": "agent", "origin_actor": "agent", "created_at": ts, "updated_at": ts},
                    {"row_id": "cr-1", "column_id": "cc-1"},
                )
                tx.insert_row("compare_evidence", {"id": "ce-1", "row_id": "cr-1", "column_id": "cc-1", "quote_id": "q-sole-ce"}, {"id": "ce-1"})
                tx.insert_row(
                    "compare_cells",
                    {"row_id": "cr-1", "column_id": "cc-2", "value": "not_addressed", "owner": "agent", "origin_actor": "agent", "created_at": ts, "updated_at": ts},
                    {"row_id": "cr-1", "column_id": "cc-2"},
                )
                tx.insert_row("compare_evidence", {"id": "ce-2", "row_id": "cr-1", "column_id": "cc-2", "quote_id": "q-na"}, {"id": "ce-2"})

            # removed=1 method_quote blocks agent even without for_delete
            with self.assertRaises(AuthorityError):
                require_quote_writable(db.conn, "q-rem", "agent")

            # Sole backing quote of finding or non-not_addressed compare_cell blocks for_delete=True, not for_delete=False
            require_quote_writable(db.conn, "q-sole-fn", "agent")
            require_quote_writable(db.conn, "q-sole-ce", "agent")
            with self.assertRaises(AuthorityError):
                require_quote_writable(db.conn, "q-sole-fn", "agent", for_delete=True)
            with self.assertRaises(AuthorityError):
                require_quote_writable(db.conn, "q-sole-ce", "agent", for_delete=True)

            # Multi-quoted finding and not_addressed cell remain deletable by agent
            require_quote_writable(db.conn, "q-multi-1", "agent", for_delete=True)
            require_quote_writable(db.conn, "q-na", "agent", for_delete=True)

            # Sole quote of synthesized (<2 live claims) or model (<1 live claim) blocks for_delete=True
            with db.transaction(actor="human") as tx:
                for qid in ("q-sf-bad", "q-sf-ok", "q-mo-bad", "q-mo-ok"):
                    tx.insert_row(
                        "quotes",
                        {"id": qid, "source_id": "src-1", "text": qid, "owner": "agent", "origin_actor": "agent", "created_at": ts, "updated_at": ts},
                        {"id": qid},
                    )
                for iid, kind in (("sf-bad", "synthesized"), ("sf-ok", "synthesized"), ("mo-bad", "model"), ("mo-ok", "model")):
                    tx.insert_row(
                        "items",
                        {"id": iid, "kind": kind, "statement": iid, "owner": "agent", "origin_actor": "agent", "created_at": ts, "updated_at": ts},
                        {"id": iid},
                    )
                tx.insert_row("item_quotes", {"item_id": "sf-bad", "quote_id": "q-sf-bad", "position": 0}, {"item_id": "sf-bad", "quote_id": "q-sf-bad"})
                tx.insert_row("item_quotes", {"item_id": "sf-ok", "quote_id": "q-sf-ok", "position": 0}, {"item_id": "sf-ok", "quote_id": "q-sf-ok"})
                tx.insert_row("item_quotes", {"item_id": "mo-bad", "quote_id": "q-mo-bad", "position": 0}, {"item_id": "mo-bad", "quote_id": "q-mo-bad"})
                tx.insert_row("item_quotes", {"item_id": "mo-ok", "quote_id": "q-mo-ok", "position": 0}, {"item_id": "mo-ok", "quote_id": "q-mo-ok"})
                # sf-bad has only 1 live claim (needs >=2); sf-ok has 2 live claims
                tx.insert_row(
                    "item_relations",
                    {"src_item_id": "sf-bad", "rel": "supports", "dst_item_id": "fn-sole", "owner": "agent", "origin_actor": "agent", "created_at": ts, "updated_at": ts},
                    {"src_item_id": "sf-bad", "rel": "supports", "dst_item_id": "fn-sole"},
                )
                tx.insert_row(
                    "item_relations",
                    {"src_item_id": "sf-ok", "rel": "supports", "dst_item_id": "fn-sole", "owner": "agent", "origin_actor": "agent", "created_at": ts, "updated_at": ts},
                    {"src_item_id": "sf-ok", "rel": "supports", "dst_item_id": "fn-sole"},
                )
                tx.insert_row(
                    "item_relations",
                    {"src_item_id": "sf-ok", "rel": "contests", "dst_item_id": "fn-multi", "owner": "agent", "origin_actor": "agent", "created_at": ts, "updated_at": ts},
                    {"src_item_id": "sf-ok", "rel": "contests", "dst_item_id": "fn-multi"},
                )
                # mo-bad has only a question (doesn't count); mo-ok has 1 live claim
                tx.insert_row(
                    "item_relations",
                    {"src_item_id": "mo-bad", "rel": "supports", "dst_item_id": "rq-1", "owner": "agent", "origin_actor": "agent", "created_at": ts, "updated_at": ts},
                    {"src_item_id": "mo-bad", "rel": "supports", "dst_item_id": "rq-1"},
                )
                tx.insert_row(
                    "item_relations",
                    {"src_item_id": "mo-ok", "rel": "supports", "dst_item_id": "fn-sole", "owner": "agent", "origin_actor": "agent", "created_at": ts, "updated_at": ts},
                    {"src_item_id": "mo-ok", "rel": "supports", "dst_item_id": "fn-sole"},
                )

            with self.assertRaises(AuthorityError):
                require_quote_writable(db.conn, "q-sf-bad", "agent", for_delete=True)
            with self.assertRaises(AuthorityError):
                require_quote_writable(db.conn, "q-mo-bad", "agent", for_delete=True)
            require_quote_writable(db.conn, "q-sf-ok", "agent", for_delete=True)
            require_quote_writable(db.conn, "q-mo-ok", "agent", for_delete=True)
        finally:
            db.close()

    def test_pos_int_rejects_unicode_superscript_digits(self) -> None:
        from litkit import model_spec

        self.assertIsNone(model_spec._pos_int("²"))
        self.assertIsNone(model_spec._pos_int("³"))
        self.assertEqual(model_spec._pos_int("4096"), 4096)

    def test_embeddings_send_strips_trailing_slash_from_url(self) -> None:
        from types import SimpleNamespace
        from unittest import mock

        from litkit import embeddings as emb_client

        seen_urls: list[str] = []

        class _Resp:
            def __enter__(self) -> _Resp:
                return self

            def __exit__(self, *args: object) -> None:
                return None

            def read(self) -> bytes:
                return b'{"embeddings": [[1.0, 0.0]]}'

        def _fake_open(req, handlers, timeout):
            seen_urls.append(req.full_url)
            return _Resp()

        s = SimpleNamespace(url="http://localhost:11434/", model="nomic-embed-text")
        with mock.patch.object(emb_client, "_open", side_effect=_fake_open):
            out = emb_client.post(s, ["hello"])
        self.assertEqual(seen_urls, ["http://localhost:11434/api/embed"])
        self.assertEqual(out, [[1.0, 0.0]])

    def test_concurrent_rollback_does_not_abort_select_cursors(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            db = Database(Path(tmp) / ".litkit" / "litkit.db")
            try:
                for i in (1, 2, 3):
                    _seed_source(db, sid=f"src-{i}", slug=f"paper-{i}")

                # Open SELECT cursors (partially fetched, untouched, iterating) before a ROLLBACK on another thread
                cur_partial = db.conn.execute("SELECT id FROM sources ORDER BY id")
                cur_unread = db.conn.execute("SELECT id FROM sources ORDER BY id")
                cur_iter = db.conn.execute("SELECT id FROM sources ORDER BY id")
                self.assertEqual(cur_partial.fetchone()["id"], "src-1")
                self.assertEqual(next(cur_iter)["id"], "src-1")

                rollback_done = threading.Event()
                tx_errors: list[BaseException] = []

                def _failing_tx() -> None:
                    try:
                        with db.transaction(actor="human") as tx:
                            tx.conn.execute("CREATE TEMP TABLE _rollback_probe (x INTEGER)")
                            raise RuntimeError("trigger rollback")
                    except RuntimeError:
                        pass
                    except BaseException as exc:  # pragma: no cover
                        tx_errors.append(exc)
                    finally:
                        rollback_done.set()

                t = threading.Thread(target=_failing_tx)
                t.start()
                self.assertTrue(rollback_done.wait(timeout=5.0))
                t.join(timeout=5.0)
                self.assertEqual(tx_errors, [])

                # None of the open cursors may abort with SQLITE_ABORT_ROLLBACK
                self.assertEqual([r["id"] for r in cur_partial.fetchall()], ["src-2", "src-3"])
                self.assertEqual([r["id"] for r in cur_unread.fetchall()], ["src-1", "src-2", "src-3"])
                self.assertEqual([r["id"] for r in cur_iter], ["src-2", "src-3"])
                self.assertIsNone(cur_partial.fetchone())

                # A SELECT cursor sees a consistent point-in-time snapshot even if a later commit deletes a row,
                # and does not block WAL checkpointing with "database table is locked"
                cur_snap = db.conn.execute("SELECT id FROM sources ORDER BY id")
                self.assertEqual(cur_snap.fetchone()["id"], "src-1")
                db.checkpoint()
                with db.transaction(actor="human") as tx:
                    tx.delete_row("sources", {"id": "src-2"})
                self.assertEqual([r["id"] for r in cur_snap.fetchall()], ["src-2", "src-3"])

                # Verify materialized cursor API: description, rowcount, lastrowid, arraysize, fetchmany, close,
                # RETURNING, executemany, executescript
                ts = now_iso()
                _seed_source(db, sid="src-2", slug="paper-2")
                cur_fm = db.conn.execute("SELECT id FROM sources ORDER BY id")
                self.assertEqual([c[0] for c in cur_fm.description], ["id"])
                self.assertEqual(cur_fm.rowcount, -1)
                cur_fm.arraysize = 2
                self.assertEqual([r["id"] for r in cur_fm.fetchmany()], ["src-1", "src-2"])
                self.assertEqual([r["id"] for r in cur_fm.fetchmany(0)], [])
                self.assertEqual([r["id"] for r in cur_fm.fetchmany(5)], ["src-3"])
                self.assertEqual(cur_fm.fetchmany(), [])
                cur_fm.close()
                cur_fm.close()
                with self.assertRaises(sqlite3.ProgrammingError):
                    cur_fm.fetchone()
                with self.assertRaises(sqlite3.ProgrammingError):
                    cur_fm.fetchall()
                with self.assertRaises(sqlite3.ProgrammingError):
                    cur_fm.fetchmany()
                with self.assertRaises(sqlite3.ProgrammingError):
                    next(cur_fm)

                cur_dml = db.conn.execute(
                    "INSERT INTO studies(id, name, updated_at) VALUES (?, ?, ?) RETURNING id, name",
                    ("st-ret", "Ret Study", ts),
                )
                self.assertEqual([c[0] for c in cur_dml.description], ["id", "name"])
                self.assertEqual(cur_dml.rowcount, 1)
                self.assertIsNotNone(cur_dml.lastrowid)
                self.assertEqual(dict(cur_dml.fetchone()), {"id": "st-ret", "name": "Ret Study"})

                cur_many = db.conn.executemany(
                    "INSERT INTO studies(id, name, updated_at) VALUES (?, ?, ?)",
                    [("st-m1", "M1", ts), ("st-m2", "M2", ts)],
                )
                self.assertIsNone(cur_many.description)
                self.assertEqual(cur_many.rowcount, 2)
                self.assertEqual(cur_many.fetchall(), [])

                cur_script = db.conn.executescript(
                    "CREATE TEMP TABLE tmp_cursor_check (x INTEGER); INSERT INTO tmp_cursor_check VALUES (7);"
                )
                self.assertIsNone(cur_script.description)
                self.assertEqual(db.conn.execute("SELECT x FROM tmp_cursor_check").fetchone()["x"], 7)
            finally:
                db.close()

    def test_commit_listeners_run_without_holding_db_lock(self) -> None:
        import threading

        with tempfile.TemporaryDirectory() as td:
            db = Database(Path(td) / "litkit.db")
            try:
                lock_free: list[bool] = []

                def _listener(_rev: int, _tables: set[str]) -> None:
                    # Must probe db._lock from another thread because Database._lock is an RLock.
                    def _probe() -> None:
                        acquired = db._lock.acquire(blocking=False)
                        try:
                            lock_free.append(acquired)
                        finally:
                            if acquired:
                                db._lock.release()

                    t = threading.Thread(target=_probe)
                    t.start()
                    t.join(timeout=2.0)

                db.add_commit_listener(_listener)
                with db.transaction(actor="human", tool="test") as tx:
                    tx.insert_row(
                        "collections",
                        {"id": "col-lock", "name": "LockCheck", "parent_id": None, "description": "", "updated_at": now_iso()},
                        {"id": "col-lock"},
                    )
                self.assertEqual(lock_free, [True])
            finally:
                db.close()


if __name__ == "__main__":
    unittest.main()
