import tempfile
import unittest
from pathlib import Path

from chatframe.assembler import assemble, render_system_block, sections_json
from chatframe.models import Classification, Label
from chatframe.store import Store


class StoreAssemblerTests(unittest.TestCase):
    def make_store(self) -> Store:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        return Store.create(Path(tmp.name) / "chatframe.db")

    def test_accepted_artifact_enters_context_on_same_branch(self):
        store = self.make_store()
        session_id, _ = store.open_session("demo", "Build the MVP")
        user_turn = store.append_turn(session_id, "user", "Draft the plan")
        assistant_turn = store.append_turn(
            session_id, "assistant", "Plan:\n1. Wire UI\n2. Add tests")

        frame = store.view(assistant_turn).live_stack[-1]
        store.add_artifact_op(assistant_turn, frame.id, "mvp-plan", assistant_turn)

        ctx = assemble(store, assistant_turn)
        rendered = render_system_block(ctx)

        self.assertIn("## Accepted artifacts", rendered)
        self.assertIn("### mvp-plan", rendered)
        self.assertIn("Wire UI", rendered)
        self.assertEqual(store.artifact_rows_at(assistant_turn)[0]["name"], "mvp-plan")

        sibling_user_turn = store.append_turn(
            session_id, "user", "Try a different branch", parent_turn_id=user_turn)
        sibling_ctx = assemble(store, sibling_user_turn)
        self.assertEqual(sibling_ctx.artifacts, [])

    def test_pin_and_evict_are_path_scoped(self):
        store = self.make_store()
        session_id, _ = store.open_session("demo", "Build the MVP")
        user_turn = store.append_turn(session_id, "user", "Draft the plan")
        assistant_turn = store.append_turn(session_id, "assistant", "x" * 5_000)

        frame = store.view(assistant_turn).live_stack[-1]
        store.add_artifact_op(assistant_turn, frame.id, "large-plan", assistant_turn)

        store.add_context_op(assistant_turn, "evict", "large-plan")
        evicted = assemble(store, assistant_turn)
        self.assertEqual(evicted.artifacts, [])

        store.add_context_op(assistant_turn, "pin", "large-plan")
        pinned = assemble(store, assistant_turn, budget_tokens=500)
        self.assertEqual(pinned.artifacts[0]["name"], "large-plan")
        self.assertTrue(pinned.artifacts[0]["pinned"])
        self.assertIsNotNone(pinned.artifacts[0]["content"])

        sibling_user_turn = store.append_turn(
            session_id, "user", "Try another branch", parent_turn_id=user_turn)
        sibling = assemble(store, sibling_user_turn)
        self.assertEqual(sibling.artifacts, [])

    def test_fresh_store_resumes_head_branch_artifacts_and_receipts(self):
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "chatframe.db"
            store = Store.create(db_path)
            session_id, _ = store.open_session("demo", "Build the MVP")

            user_turn = store.append_turn(session_id, "user", "Let's wire the UI")
            push = Classification(
                label=Label.PUSH,
                confidence=1.0,
                new_goal="Wire the live UI",
            )
            store.add_label(user_turn, push, source="user")
            store.apply_stack_effect(session_id, user_turn, push)

            ctx = assemble(store, user_turn)
            rendered_before = render_system_block(ctx)
            assistant_head = store.append_turn(
                session_id,
                "assistant",
                "UI plan:\n1. Session form\n2. Transcript\n3. Context rail",
                parent_turn_id=user_turn,
                advance_head=False,
            )
            receipt_hash = store.record_render(
                assistant_head,
                rendered_before,
                sections_json(ctx),
                {"model": "test-model", "temperature": 0.0, "budget": 24_000},
            )

            assistant_variant = store.append_turn(
                session_id,
                "assistant",
                "Alternative UI plan",
                parent_turn_id=user_turn,
                advance_head=False,
            )
            store.record_render(
                assistant_variant,
                rendered_before,
                sections_json(ctx),
                {"model": "test-model", "temperature": 0.7, "budget": 24_000},
            )

            head_frame = store.view(assistant_head).live_stack[-1]
            store.add_artifact_op(assistant_head, head_frame.id, "ui-plan", assistant_head)
            store.add_context_op(assistant_head, "pin", "ui-plan")
            store.set_head(session_id, assistant_head)
            expected_context = render_system_block(assemble(store, assistant_head))
            store.conn.close()

            resumed = Store(db_path)

            self.assertEqual(resumed.head(session_id), assistant_head)
            self.assertEqual(
                [turn["id"] for turn in resumed.transcript(session_id)],
                [user_turn, assistant_head],
            )
            self.assertEqual(resumed.receipt(assistant_head)["assembly_hash"], receipt_hash)
            self.assertEqual(len(resumed.variants(assistant_head)), 2)

            resumed_artifacts = resumed.artifact_rows_at(resumed.head(session_id))
            self.assertEqual(resumed_artifacts[0]["name"], "ui-plan")
            self.assertIn("Session form", resumed_artifacts[0]["content"])

            resumed_context = render_system_block(assemble(resumed, resumed.head(session_id)))
            self.assertEqual(resumed_context, expected_context)
            self.assertIn("Wire the live UI", resumed_context)
            self.assertIn("### ui-plan", resumed_context)

            variant_context = render_system_block(assemble(resumed, assistant_variant))
            self.assertNotIn("### ui-plan", variant_context)
            resumed.conn.close()

    def test_correct_propagation_marks_branch_artifacts_stale(self):
        store = self.make_store()
        session_id, _ = store.open_session("demo", "Build the MVP")
        premise = store.append_turn(session_id, "user", "Use Redis for queues")
        artifact_turn = store.append_turn(
            session_id,
            "assistant",
            "Architecture plan: Redis queues feed the worker.",
        )
        frame = store.view(artifact_turn).live_stack[-1]
        store.add_artifact_op(artifact_turn, frame.id, "architecture", artifact_turn)

        correction_turn = store.append_turn(
            session_id,
            "user",
            "Correction: no Redis; use SQLite-backed jobs.",
        )
        correction = Classification(
            label=Label.CORRECT,
            confidence=1.0,
            reason="no Redis; use SQLite-backed jobs",
            target_turn_ids=[premise],
        )
        correction.frame_id = frame.id
        store.add_label(correction_turn, correction, source="user")
        store.apply_stack_effect(session_id, correction_turn, correction)

        result = store.propagate_staleness(session_id)
        self.assertEqual(result["stales_written"], 1)
        self.assertTrue(store.artifact_rows_at(correction_turn)[0]["stale"])
        self.assertIn(
            "STALE",
            render_system_block(assemble(store, correction_turn)),
        )

        second = store.propagate_staleness(session_id)
        self.assertEqual(second["stales_written"], 0)

    def test_correct_propagation_does_not_cross_branches(self):
        store = self.make_store()
        session_id, _ = store.open_session("demo", "Build the MVP")
        premise = store.append_turn(session_id, "user", "Use Redis for queues")
        artifact_turn = store.append_turn(
            session_id,
            "assistant",
            "Architecture plan: Redis queues feed the worker.",
            parent_turn_id=premise,
            advance_head=False,
        )
        frame = store.view(artifact_turn).live_stack[-1]
        store.add_artifact_op(artifact_turn, frame.id, "architecture", artifact_turn)

        sibling_turn = store.append_turn(
            session_id,
            "assistant",
            "Alternative plan: keep queue choice open.",
            parent_turn_id=premise,
            advance_head=False,
        )
        correction_turn = store.append_turn(
            session_id,
            "user",
            "Correction: no Redis.",
            parent_turn_id=sibling_turn,
        )
        correction = Classification(
            label=Label.CORRECT,
            confidence=1.0,
            reason="no Redis",
            target_turn_ids=[premise],
        )
        correction.frame_id = frame.id
        store.add_label(correction_turn, correction, source="user")
        store.apply_stack_effect(session_id, correction_turn, correction)

        result = store.propagate_staleness(session_id)
        self.assertEqual(result["stales_written"], 0)
        self.assertFalse(store.artifact_rows_at(artifact_turn)[0]["stale"])

    def test_offline_job_promotes_repeated_constraints_to_invariants(self):
        store = self.make_store()
        session_id, _ = store.open_session("demo", "Build the MVP")

        first = store.append_turn(session_id, "user", "Before we start, no Redis.")
        second = store.append_turn(session_id, "user", "Reminder: no Redis.")
        for turn in (first, second):
            store.add_label(
                turn,
                Classification(
                    label=Label.PREEMPT,
                    confidence=1.0,
                    reason="no Redis",
                ),
                source="user",
            )

        result = store.promote_invariants(session_id, min_support=2)
        self.assertEqual(result["invariants_promoted"], 1)
        self.assertIn("no Redis", render_system_block(assemble(store, second)))

        rerun = store.promote_invariants(session_id, min_support=2)
        self.assertEqual(rerun["invariants_promoted"], 0)

    def test_offline_job_mines_skill_candidates_and_respects_dismissals(self):
        store = self.make_store()
        session_id, _ = store.open_session("demo", "Build the MVP")

        first_user = store.append_turn(session_id, "user", "Draft deploy steps")
        first_answer = store.append_turn(
            session_id,
            "assistant",
            "Deploy checklist\n1. Build\n2. Smoke test",
        )
        first_accept = store.append_turn(session_id, "user", "Looks good")
        accept_first = Classification(
            label=Label.ACCEPT,
            confidence=1.0,
            target_turn_ids=[first_answer],
        )
        store.add_label(first_accept, accept_first, source="user")
        store.apply_stack_effect(session_id, first_accept, accept_first)

        second_user = store.append_turn(session_id, "user", "Draft deploy steps again")
        second_answer = store.append_turn(
            session_id,
            "assistant",
            "Deploy checklist\n1. Build\n2. Smoke test",
        )
        second_accept = store.append_turn(session_id, "user", "Looks good")
        accept_second = Classification(
            label=Label.ACCEPT,
            confidence=1.0,
            target_turn_ids=[second_answer],
        )
        store.add_label(second_accept, accept_second, source="user")
        store.apply_stack_effect(session_id, second_accept, accept_second)

        result = store.mine_skill_candidates(session_id, min_support=2)
        self.assertEqual(result["candidates_created"], 1)
        candidates = store.skill_candidate_rows()
        self.assertEqual(candidates[0]["support_count"], 2)
        self.assertIn("Deploy checklist", candidates[0]["description"])

        store.review_skill_candidate(candidates[0]["id"], "dismissed")
        rerun = store.mine_skill_candidates(session_id, min_support=2)
        self.assertEqual(rerun["dismissed_skipped"], 1)
        self.assertEqual(len(store.skill_candidate_rows()), 1)

    def test_path_view_cache_invalidates_on_local_writes(self):
        store = self.make_store()
        session_id, _ = store.open_session("demo", "Build the MVP")
        turn = store.append_turn(session_id, "user", "Draft the plan")

        first = store.view(turn)
        second = store.view(turn)
        self.assertIs(first, second)

        store.add_context_op(turn, "pin", "plan")
        refreshed = store.view(turn)

        self.assertIsNot(first, refreshed)
        self.assertIn("plan", refreshed.pins)

    def test_path_view_cache_invalidates_on_external_writes(self):
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "chatframe.db"
            first_store = Store.create(db_path)
            session_id, _ = first_store.open_session("demo", "Build the MVP")
            turn = first_store.append_turn(session_id, "user", "Draft the plan")
            cached = first_store.view(turn)
            self.assertEqual(cached.pins, set())

            second_store = Store(db_path)
            second_store.add_context_op(turn, "pin", "external-plan")
            second_store.conn.close()

            refreshed = first_store.view(turn)
            self.assertIn("external-plan", refreshed.pins)
            first_store.conn.close()


if __name__ == "__main__":
    unittest.main()
