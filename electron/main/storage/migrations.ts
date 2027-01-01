import crypto from "node:crypto";
import type {
  DatabaseClientPort,
  MigrationRecord,
  MigrationReport,
} from "../ports/storage";
import { runTransactionSync } from "./transaction";

export interface DatabaseMigration {
  version: number;
  name: string;
  sql: string;
  legacyChecksums?: readonly string[];
}

const MIGRATIONS: readonly DatabaseMigration[] = [
  {
    version: 1,
    name: "core_agent_platform_and_fts5_schema",
    legacyChecksums: [
      "0e6db2d7cc6d8da448e434466f7ebe992c7942053cb9983dbc6500e0f39258ad",
    ],
    sql: `
      CREATE TABLE IF NOT EXISTS locks (
        key TEXT PRIMARY KEY,
        owner_id TEXT,
        fence_token INTEGER NOT NULL DEFAULT 0,
        lease_expires_at TEXT,
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );

      CREATE TABLE IF NOT EXISTS preferences (
        owner_id TEXT PRIMARY KEY,
        notification_rule TEXT NOT NULL DEFAULT '',
        time_zone TEXT,
        quiet_start TEXT NOT NULL DEFAULT '22:00',
        quiet_end TEXT NOT NULL DEFAULT '08:00',
        quiet_hours_enabled INTEGER NOT NULL DEFAULT 1,
        locale TEXT,
        hour_cycle TEXT NOT NULL DEFAULT 'auto' CHECK (hour_cycle IN ('auto','h12','h23')),
        rules TEXT NOT NULL DEFAULT '',
        speech_voice TEXT,
        speech_reply TEXT NOT NULL DEFAULT 'auto' CHECK (speech_reply IN ('auto','voice','always','never')),
        proactive_paused INTEGER NOT NULL DEFAULT 1,
        local_keep_out_json TEXT NOT NULL DEFAULT '[]',
        local_files_enabled INTEGER NOT NULL DEFAULT 0,
        computer_use INTEGER NOT NULL DEFAULT 0,
        computer_keep_out_json TEXT NOT NULL DEFAULT '[]',
        phone_offer_dismissed INTEGER NOT NULL DEFAULT 0,
        phone_offer_turn TEXT,
        sleep_notice_seen INTEGER NOT NULL DEFAULT 0,
        owner_language TEXT,
        writing_style_json TEXT
      );

      CREATE TABLE IF NOT EXISTS threads (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        observer_session_id TEXT NOT NULL,
        chat_restarted_at TEXT,
        chat_cleared_at TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        archived_at TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS threads_active_owner
        ON threads(owner_id) WHERE archived_at IS NULL;

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        turn_id TEXT,
        session_id TEXT,
        title TEXT NOT NULL,
        done_when TEXT NOT NULL,
        now_text TEXT NOT NULL,
        waiting_for_json TEXT NOT NULL DEFAULT '[]',
        next_check TEXT,
        state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','done','cancelled')),
        result TEXT NOT NULL DEFAULT '',
        brief TEXT NOT NULL DEFAULT '',
        activity_key TEXT,
        model_json TEXT,
        steps_json TEXT NOT NULL DEFAULT '[]',
        step_index INTEGER NOT NULL DEFAULT 0,
        revision INTEGER NOT NULL DEFAULT 1,
        applied_revision INTEGER NOT NULL DEFAULT 0,
        wake_check_json TEXT,
        verified_note TEXT,
        source_message_id TEXT,
        message_id TEXT,
        finish_message_id TEXT,
        continuation_message_id TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        closed_at TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS tasks_activity
        ON tasks(owner_id, activity_key) WHERE activity_key IS NOT NULL;
      CREATE INDEX IF NOT EXISTS tasks_session ON tasks(owner_id, session_id);
      CREATE INDEX IF NOT EXISTS tasks_owner ON tasks(owner_id, state, updated_at DESC);
      CREATE INDEX IF NOT EXISTS tasks_message ON tasks(owner_id, message_id);

      CREATE TABLE IF NOT EXISTS turns (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        thread_id TEXT NOT NULL REFERENCES threads(id),
        session_id TEXT NOT NULL DEFAULT '',
        task_id TEXT REFERENCES tasks(id),
        task_revision INTEGER NOT NULL DEFAULT 1,
        source TEXT NOT NULL,
        source_id TEXT,
        message_id TEXT,
        prompt TEXT NOT NULL,
        channel TEXT NOT NULL DEFAULT 'web',
        channel_source_id TEXT,
        status TEXT NOT NULL DEFAULT 'queued',
        waiting_reason TEXT,
        background INTEGER NOT NULL DEFAULT 0,
        proactive INTEGER NOT NULL DEFAULT 0,
        start_after TEXT,
        withdrawn INTEGER NOT NULL DEFAULT 0,
        context_exhausted INTEGER NOT NULL DEFAULT 0,
        outside_action_at TEXT,
        lease_expires_at TEXT,
        fence_token INTEGER NOT NULL DEFAULT 0,
        retry_count INTEGER NOT NULL DEFAULT 0,
        parent_turn_id TEXT,
        handoff_browser_id TEXT,
        error TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        started_at TEXT,
        finished_at TEXT
      );
      CREATE TRIGGER IF NOT EXISTS turns_session_ai
      AFTER INSERT ON turns
      WHEN NEW.session_id IS NULL OR NEW.session_id = ''
      BEGIN
        UPDATE turns
        SET session_id = CASE WHEN NEW.background != 0 THEN NEW.id ELSE NEW.thread_id END
        WHERE id = NEW.id;
      END;
      CREATE INDEX IF NOT EXISTS turns_running_lease
        ON turns(owner_id, lease_expires_at) WHERE status = 'running';
      CREATE INDEX IF NOT EXISTS turns_withdrawn_message
        ON turns(message_id) WHERE withdrawn != 0;
      CREATE INDEX IF NOT EXISTS turns_reaction_message
        ON turns(owner_id, message_id) WHERE source_id LIKE 'reaction-reply:%';
      CREATE INDEX IF NOT EXISTS turns_session_queue ON turns(session_id, status);
      CREATE INDEX IF NOT EXISTS turns_owner_session_time
        ON turns(owner_id, session_id, created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS turns_owner_thread_time
        ON turns(owner_id, thread_id, created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS turns_owner_parent
        ON turns(owner_id, parent_turn_id) WHERE parent_turn_id IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS turns_owner_source
        ON turns(owner_id, source_id) WHERE source_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS turns_thread_queue
        ON turns(thread_id, status, created_at, id);
      CREATE INDEX IF NOT EXISTS turns_owner_time ON turns(owner_id, created_at, id);
      CREATE INDEX IF NOT EXISTS turns_owner_started
        ON turns(owner_id, started_at DESC, id DESC) WHERE started_at IS NOT NULL;
      CREATE INDEX IF NOT EXISTS turns_owner_active
        ON turns(owner_id) WHERE status IN ('queued','running','waiting');
      CREATE UNIQUE INDEX IF NOT EXISTS turns_proactive_queued
        ON turns(owner_id, thread_id)
        WHERE proactive != 0 AND source = 'event' AND status = 'queued';
      CREATE INDEX IF NOT EXISTS turns_task ON turns(task_id) WHERE task_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS turns_task_message ON turns(message_id) WHERE task_id IS NOT NULL;

      CREATE TABLE IF NOT EXISTS turn_events (
        id TEXT PRIMARY KEY,
        turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
        type TEXT NOT NULL,
        summary TEXT NOT NULL,
        run_id TEXT,
        parent_run_id TEXT,
        session_id TEXT,
        browser_id TEXT,
        detail TEXT,
        call_id TEXT,
        site TEXT,
        command_json TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE INDEX IF NOT EXISTS turn_events_turn_time ON turn_events(turn_id, created_at);
      CREATE INDEX IF NOT EXISTS turn_events_type_time ON turn_events(type, created_at DESC);
      CREATE INDEX IF NOT EXISTS turn_events_progress
        ON turn_events(turn_id, created_at, id) WHERE type IN ('step','steered');
      CREATE INDEX IF NOT EXISTS turn_events_call
        ON turn_events(turn_id, call_id) WHERE call_id IS NOT NULL;

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        role TEXT NOT NULL,
        text TEXT NOT NULL,
        display_text TEXT,
        audio_caption TEXT,
        thread_id TEXT REFERENCES threads(id),
        turn_id TEXT REFERENCES turns(id),
        attachments_json TEXT NOT NULL DEFAULT '[]',
        stream_id TEXT,
        reaction TEXT,
        assistant_reaction TEXT,
        assistant_reacted_at TEXT,
        reaction_revision INTEGER NOT NULL DEFAULT 0,
        reply_to_message_id TEXT REFERENCES messages(id),
        reply_quote TEXT,
        suggestions_json TEXT,
        presentation_json TEXT,
        answer_choices_json TEXT,
        question_answer_json TEXT,
        card_choice INTEGER NOT NULL DEFAULT 0,
        approval_answer INTEGER,
        delivered_channel TEXT,
        hidden_at TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE INDEX IF NOT EXISTS messages_owner_time ON messages(owner_id, created_at);
      CREATE INDEX IF NOT EXISTS messages_thread_time ON messages(thread_id, created_at);
      CREATE INDEX IF NOT EXISTS messages_turn_time ON messages(turn_id, created_at);
      CREATE INDEX IF NOT EXISTS messages_thread_visible_owner
        ON messages(owner_id, thread_id) WHERE hidden_at IS NULL;
      CREATE INDEX IF NOT EXISTS messages_thread_visible_time
        ON messages(owner_id, thread_id, created_at, id) WHERE hidden_at IS NULL;
      CREATE INDEX IF NOT EXISTS messages_hidden_thread_recent
        ON messages(owner_id, thread_id, hidden_at DESC, id DESC) WHERE hidden_at IS NOT NULL;
      CREATE INDEX IF NOT EXISTS messages_task_suggestions
        ON messages(thread_id) WHERE suggestions_json IS NOT NULL;
      CREATE INDEX IF NOT EXISTS messages_question_answer_reply
        ON messages(reply_to_message_id) WHERE question_answer_json IS NOT NULL;

      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
        text,
        role UNINDEXED,
        owner_id UNINDEXED,
        content='messages',
        content_rowid='rowid',
        tokenize='porter unicode61'
      );
      CREATE TRIGGER IF NOT EXISTS messages_fts_ai AFTER INSERT ON messages BEGIN
        INSERT INTO messages_fts(rowid, text, role, owner_id)
        VALUES (new.rowid, new.text, new.role, new.owner_id);
      END;
      CREATE TRIGGER IF NOT EXISTS messages_fts_ad AFTER DELETE ON messages BEGIN
        INSERT INTO messages_fts(messages_fts, rowid, text, role, owner_id)
        VALUES ('delete', old.rowid, old.text, old.role, old.owner_id);
      END;
      CREATE TRIGGER IF NOT EXISTS messages_fts_au AFTER UPDATE ON messages BEGIN
        INSERT INTO messages_fts(messages_fts, rowid, text, role, owner_id)
        VALUES ('delete', old.rowid, old.text, old.role, old.owner_id);
        INSERT INTO messages_fts(rowid, text, role, owner_id)
        VALUES (new.rowid, new.text, new.role, new.owner_id);
      END;

      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        thread_id TEXT REFERENCES threads(id),
        turn_id TEXT REFERENCES turns(id),
        execution_turn_id TEXT REFERENCES turns(id),
        action TEXT NOT NULL,
        args_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        expected_revision INTEGER,
        instruction_change_json TEXT,
        details_json TEXT,
        title TEXT,
        decline TEXT,
        card_question TEXT,
        source_message_id TEXT REFERENCES messages(id) ON DELETE SET NULL,
        confirmation_message_id TEXT REFERENCES messages(id) ON DELETE SET NULL,
        result_json TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE INDEX IF NOT EXISTS approvals_turn ON approvals(turn_id);
      CREATE INDEX IF NOT EXISTS approvals_execution_turn ON approvals(execution_turn_id);
      CREATE INDEX IF NOT EXISTS approvals_confirmation_message
        ON approvals(confirmation_message_id);
      CREATE INDEX IF NOT EXISTS approvals_memory_save
        ON approvals(owner_id, source_message_id) WHERE action = 'vizzard_memory_save';

      CREATE TABLE IF NOT EXISTS card_offers (
        id TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        thread_id TEXT NOT NULL REFERENCES threads(id),
        kind TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        valid_until TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        PRIMARY KEY (owner_id, thread_id, id)
      );
      CREATE INDEX IF NOT EXISTS card_offers_expiry
        ON card_offers(valid_until) WHERE valid_until IS NOT NULL;

      CREATE TABLE IF NOT EXISTS card_interactions (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        thread_id TEXT NOT NULL REFERENCES threads(id),
        message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        turn_id TEXT REFERENCES turns(id),
        session_id TEXT NOT NULL,
        task_id TEXT,
        task_revision INTEGER,
        options_json TEXT NOT NULL,
        multiple INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'open'
          CHECK (status IN ('open','selected','fulfilled','superseded','expired','cancelled')),
        selected_option_ids_json TEXT,
        valid_until TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE INDEX IF NOT EXISTS card_interactions_message
        ON card_interactions(owner_id, message_id);
      CREATE INDEX IF NOT EXISTS card_interactions_session_open
        ON card_interactions(owner_id, session_id) WHERE status = 'open';

      CREATE TABLE IF NOT EXISTS schedules (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        title TEXT NOT NULL,
        prompt TEXT NOT NULL,
        cron TEXT,
        time_zone TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        kind TEXT NOT NULL DEFAULT 'recurring',
        run_at TEXT,
        revision INTEGER NOT NULL DEFAULT 0,
        next_run_at TEXT,
        job_id TEXT,
        authority_json TEXT,
        baseline_observation_json TEXT,
        watch_json TEXT,
        watch_marker TEXT,
        model_json TEXT,
        default_key TEXT,
        skipped_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );

      CREATE TABLE IF NOT EXISTS schedule_runs (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        schedule_id TEXT NOT NULL,
        schedule_revision INTEGER NOT NULL,
        job_id TEXT UNIQUE NOT NULL,
        title TEXT NOT NULL,
        turn_id TEXT REFERENCES turns(id),
        scheduled_for TEXT NOT NULL,
        time_zone TEXT NOT NULL,
        authority_json TEXT,
        baseline_observation_json TEXT,
        observation_json TEXT,
        observed_at TEXT,
        skipped_json TEXT NOT NULL DEFAULT '[]',
        notice_shown INTEGER NOT NULL DEFAULT 0,
        model_failed INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE INDEX IF NOT EXISTS schedule_runs_owner_time
        ON schedule_runs(owner_id, created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS schedule_runs_schedule
        ON schedule_runs(owner_id, schedule_id, created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS schedule_runs_schedule_scheduled
        ON schedule_runs(owner_id, schedule_id, scheduled_for DESC, created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS schedule_runs_turn
        ON schedule_runs(owner_id, turn_id);

      CREATE TABLE IF NOT EXISTS first_briefs (
        owner_id TEXT PRIMARY KEY,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );

      CREATE TABLE IF NOT EXISTS memory_entries (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        area TEXT NOT NULL,
        slug TEXT NOT NULL,
        title TEXT NOT NULL,
        text TEXT NOT NULL,
        confidence TEXT NOT NULL DEFAULT 'stated' CHECK (confidence IN ('tentative','observed','stated')),
        source_message_id TEXT,
        source_quote TEXT,
        expires_at TEXT,
        archived_at TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        UNIQUE(owner_id, area, slug)
      );
      CREATE INDEX IF NOT EXISTS memory_entries_owner_area
        ON memory_entries(owner_id, area) WHERE archived_at IS NULL;

      CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
        title,
        text,
        area UNINDEXED,
        slug UNINDEXED,
        owner_id UNINDEXED,
        content='memory_entries',
        content_rowid='rowid',
        tokenize='porter unicode61'
      );
      CREATE TRIGGER IF NOT EXISTS memory_fts_ai AFTER INSERT ON memory_entries BEGIN
        INSERT INTO memory_fts(rowid, title, text, area, slug, owner_id)
        VALUES (new.rowid, new.title, new.text, new.area, new.slug, new.owner_id);
      END;
      CREATE TRIGGER IF NOT EXISTS memory_fts_ad AFTER DELETE ON memory_entries BEGIN
        INSERT INTO memory_fts(memory_fts, rowid, title, text, area, slug, owner_id)
        VALUES ('delete', old.rowid, old.title, old.text, old.area, old.slug, old.owner_id);
      END;
      CREATE TRIGGER IF NOT EXISTS memory_fts_au AFTER UPDATE ON memory_entries BEGIN
        INSERT INTO memory_fts(memory_fts, rowid, title, text, area, slug, owner_id)
        VALUES ('delete', old.rowid, old.title, old.text, old.area, old.slug, old.owner_id);
        INSERT INTO memory_fts(rowid, title, text, area, slug, owner_id)
        VALUES (new.rowid, new.title, new.text, new.area, new.slug, new.owner_id);
      END;

      CREATE TABLE IF NOT EXISTS learned_skills (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        slug TEXT NOT NULL,
        title TEXT NOT NULL,
        instructions TEXT NOT NULL,
        triggers_json TEXT NOT NULL DEFAULT '[]',
        version INTEGER NOT NULL DEFAULT 1,
        history_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','stale','disabled')),
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        edited_by_owner INTEGER NOT NULL DEFAULT 0,
        last_used_at TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        UNIQUE(owner_id, slug)
      );
      CREATE INDEX IF NOT EXISTS learned_skills_owner_status
        ON learned_skills(owner_id, status);

      CREATE TABLE IF NOT EXISTS proactive_sources (
        owner_id TEXT NOT NULL,
        source_id TEXT NOT NULL,
        label TEXT NOT NULL,
        checked_at TEXT,
        status TEXT NOT NULL,
        revision TEXT NOT NULL,
        policy TEXT,
        cursor TEXT,
        scan_since TEXT,
        scan_started TEXT,
        complete_at TEXT,
        next_poll TEXT,
        change_token TEXT,
        failures INTEGER NOT NULL DEFAULT 0,
        signal_version INTEGER NOT NULL DEFAULT 0,
        inspected_signal INTEGER NOT NULL DEFAULT 0,
        claimed_signal INTEGER NOT NULL DEFAULT 0,
        scan_policy TEXT,
        scan_token TEXT,
        scan_signal INTEGER,
        claimed_policy TEXT,
        claimed_token TEXT,
        scan_turn_id TEXT,
        scan_checkpoint_json TEXT,
        events_json TEXT NOT NULL DEFAULT '[]',
        claimed_turn TEXT,
        reads_json TEXT NOT NULL DEFAULT '[]',
        reads_turn TEXT,
        quiet_checks INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (owner_id, source_id)
      );

      CREATE TABLE IF NOT EXISTS proactive_issues (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        identity TEXT NOT NULL,
        proposal_json TEXT NOT NULL,
        sources_json TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'open',
        next_check TEXT,
        snoozed_until TEXT,
        notified_at TEXT,
        notified_versions TEXT,
        pending_delivery TEXT,
        notified_deadline TEXT,
        message_id TEXT REFERENCES messages(id) ON DELETE SET NULL,
        feedback TEXT,
        policy TEXT NOT NULL,
        claimed_turn TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        UNIQUE(owner_id, identity)
      );
      CREATE INDEX IF NOT EXISTS proactive_issues_due
        ON proactive_issues(owner_id, next_check) WHERE state IN ('open','offered');

      CREATE TABLE IF NOT EXISTS proactive_closures (
        owner_id TEXT NOT NULL,
        identity TEXT NOT NULL,
        state TEXT NOT NULL,
        matter_key TEXT NOT NULL,
        primary_record_json TEXT NOT NULL,
        sources_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (owner_id, identity)
      );

      CREATE TABLE IF NOT EXISTS proactive_evidence (
        owner_id TEXT NOT NULL,
        source_id TEXT NOT NULL,
        resource_id TEXT NOT NULL,
        source_revision TEXT NOT NULL,
        version TEXT NOT NULL,
        available INTEGER,
        url TEXT,
        retry_after TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        screen_policy TEXT,
        checked_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        turn_id TEXT NOT NULL REFERENCES turns(id),
        PRIMARY KEY (owner_id, source_id, resource_id)
      );
      CREATE INDEX IF NOT EXISTS proactive_evidence_retry
        ON proactive_evidence(owner_id, retry_after) WHERE available IS NULL;

      CREATE TABLE IF NOT EXISTS vault_entries (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL DEFAULT 'ws-general',
        label TEXT NOT NULL,
        origin TEXT NOT NULL,
        username_hint TEXT NOT NULL,
        ciphertext TEXT NOT NULL,
        totp_ciphertext TEXT,
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE INDEX IF NOT EXISTS vault_entries_owner ON vault_entries(owner_id);
      CREATE INDEX IF NOT EXISTS vault_entries_owner_origin ON vault_entries(owner_id, origin);
      CREATE INDEX IF NOT EXISTS vault_entries_owner_updated
        ON vault_entries(owner_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS vault_cards (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        label TEXT NOT NULL,
        brand TEXT NOT NULL,
        last4 TEXT NOT NULL,
        expiry_month INTEGER NOT NULL,
        expiry_year INTEGER NOT NULL,
        ciphertext TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE INDEX IF NOT EXISTS vault_cards_owner ON vault_cards(owner_id);
      CREATE INDEX IF NOT EXISTS vault_cards_owner_updated
        ON vault_cards(owner_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS vault_uses (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        root_turn_id TEXT,
        turn_id TEXT,
        origin TEXT NOT NULL,
        kind TEXT NOT NULL,
        item_id TEXT,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE INDEX IF NOT EXISTS vault_uses_owner ON vault_uses(owner_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS vault_uses_root
        ON vault_uses(owner_id, root_turn_id, origin, kind, item_id);

      CREATE TABLE IF NOT EXISTS vault_activity (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        action TEXT NOT NULL,
        origin TEXT NOT NULL,
        item_id TEXT,
        item_kind TEXT,
        task TEXT NOT NULL DEFAULT '',
        reason TEXT NOT NULL,
        payment_id TEXT,
        amount_minor INTEGER,
        currency TEXT,
        basis_json TEXT
      );
      CREATE INDEX IF NOT EXISTS vault_activity_owner_time
        ON vault_activity(owner_id, at DESC, id DESC);
      CREATE UNIQUE INDEX IF NOT EXISTS vault_activity_payment
        ON vault_activity(owner_id, payment_id, action) WHERE payment_id IS NOT NULL;

      CREATE TABLE IF NOT EXISTS vault_key_check (
        owner_id TEXT PRIMARY KEY,
        check_blob TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );

      CREATE TABLE IF NOT EXISTS vault_app_grants (
        owner_id TEXT NOT NULL,
        app_id TEXT NOT NULL,
        item_id TEXT NOT NULL,
        granted_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        PRIMARY KEY (owner_id, app_id, item_id)
      );

      CREATE TABLE IF NOT EXISTS vault_payments (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        turn_id TEXT REFERENCES turns(id),
        origin TEXT NOT NULL,
        status TEXT NOT NULL,
        amount_minor INTEGER,
        currency TEXT,
        merchant TEXT,
        details_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );

      CREATE TABLE IF NOT EXISTS ledger_usage (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        turn_id TEXT REFERENCES turns(id) ON DELETE SET NULL,
        cost_usd REAL,
        run_id TEXT,
        parent_run_id TEXT,
        session_id TEXT,
        browser_id TEXT,
        details_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE INDEX IF NOT EXISTS ledger_usage_owner_time
        ON ledger_usage(owner_id, created_at);
      CREATE INDEX IF NOT EXISTS ledger_usage_turn ON ledger_usage(turn_id);
      CREATE INDEX IF NOT EXISTS ledger_usage_session_time
        ON ledger_usage(session_id, created_at);

      CREATE TABLE IF NOT EXISTS app_actions (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
        action TEXT NOT NULL,
        basis_json TEXT,
        target TEXT,
        parent_run_id TEXT,
        refs_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE INDEX IF NOT EXISTS app_actions_owner_time ON app_actions(owner_id, created_at);
      CREATE INDEX IF NOT EXISTS app_actions_turn ON app_actions(turn_id);

      CREATE TABLE IF NOT EXISTS spending_limits (
        owner_id TEXT PRIMARY KEY,
        monthly_usd REAL CHECK (monthly_usd IS NULL OR monthly_usd > 0),
        task_usd REAL CHECK (task_usd IS NULL OR task_usd > 0),
        preparation_usd REAL CHECK (preparation_usd IS NULL OR preparation_usd > 0)
      );

      CREATE TABLE IF NOT EXISTS preparation_reservations (
        owner_id TEXT NOT NULL,
        id TEXT NOT NULL,
        month TEXT NOT NULL,
        maximum_usd REAL NOT NULL CHECK (maximum_usd >= 0),
        PRIMARY KEY (owner_id, id, month)
      );

      CREATE TABLE IF NOT EXISTS model_call_traces (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
        call_json TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE INDEX IF NOT EXISTS model_call_traces_turn
        ON model_call_traces(turn_id, created_at);
      CREATE INDEX IF NOT EXISTS model_call_traces_age ON model_call_traces(created_at);

      CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        thread_id TEXT REFERENCES threads(id),
        name TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size INTEGER NOT NULL,
        storage_path TEXT NOT NULL,
        expires_at TEXT,
        deleting_at TEXT,
        artifact_group_id TEXT,
        artifact_version INTEGER,
        artifact_title TEXT,
        source_path TEXT,
        artifact_type TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE INDEX IF NOT EXISTS artifacts_cleanup
        ON artifacts(owner_id, COALESCE(deleting_at, expires_at), id)
        WHERE expires_at IS NOT NULL OR deleting_at IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS artifacts_versions
        ON artifacts(owner_id, artifact_group_id, artifact_version)
        WHERE artifact_group_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS artifacts_sources
        ON artifacts(owner_id, thread_id, source_path)
        WHERE artifact_group_id IS NOT NULL;

      CREATE TABLE IF NOT EXISTS keep_out_rules (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('local','computer','domain')),
        pattern TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        UNIQUE(owner_id, kind, pattern)
      );

      CREATE TABLE IF NOT EXISTS audio_messages (
        owner_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        thread_id TEXT NOT NULL REFERENCES threads(id),
        fingerprint TEXT NOT NULL,
        response_json TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        PRIMARY KEY (owner_id, message_id)
      );

      CREATE TABLE IF NOT EXISTS feedback_drafts (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        summary TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE INDEX IF NOT EXISTS feedback_drafts_thread
        ON feedback_drafts(owner_id, thread_id, created_at);

      CREATE TABLE IF NOT EXISTS private_objects (
        key TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        content TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
    `,
  },
  {
    version: 2,
    name: "vizzard_browser_store_and_history_fts5",
    sql: `
      CREATE TABLE IF NOT EXISTS browser_store_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );

      CREATE TABLE IF NOT EXISTS browser_store_domains (
        domain_key TEXT PRIMARY KEY,
        payload_json TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );

      CREATE TABLE IF NOT EXISTS browser_workspaces (
        id TEXT PRIMARY KEY,
        sort_order INTEGER NOT NULL DEFAULT 0,
        name TEXT NOT NULL,
        accent_hex TEXT NOT NULL,
        isolated_session INTEGER NOT NULL DEFAULT 1,
        setup_completed INTEGER NOT NULL DEFAULT 0,
        session_mode TEXT,
        synced_from_workspace_id TEXT,
        is_active INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS browser_bookmarks (
        id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        sort_order INTEGER NOT NULL DEFAULT 0,
        url TEXT NOT NULL,
        title TEXT NOT NULL,
        folder TEXT,
        pinned_to_speed_dial INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, id)
      );
      CREATE INDEX IF NOT EXISTS browser_bookmarks_ws
        ON browser_bookmarks(workspace_id, sort_order);

      CREATE TABLE IF NOT EXISTS browser_history (
        id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        sort_order INTEGER NOT NULL DEFAULT 0,
        url TEXT NOT NULL,
        title TEXT NOT NULL,
        visited_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, id)
      );
      CREATE INDEX IF NOT EXISTS browser_history_ws
        ON browser_history(workspace_id, visited_at DESC);

      CREATE VIRTUAL TABLE IF NOT EXISTS browser_history_fts USING fts5(
        title,
        url,
        workspace_id UNINDEXED,
        content='browser_history',
        content_rowid='rowid',
        tokenize='porter unicode61'
      );
      CREATE TRIGGER IF NOT EXISTS browser_history_fts_ai AFTER INSERT ON browser_history BEGIN
        INSERT INTO browser_history_fts(rowid, title, url, workspace_id)
        VALUES (new.rowid, new.title, new.url, new.workspace_id);
      END;
      CREATE TRIGGER IF NOT EXISTS browser_history_fts_ad AFTER DELETE ON browser_history BEGIN
        INSERT INTO browser_history_fts(browser_history_fts, rowid, title, url, workspace_id)
        VALUES ('delete', old.rowid, old.title, old.url, old.workspace_id);
      END;
      CREATE TRIGGER IF NOT EXISTS browser_history_fts_au AFTER UPDATE ON browser_history BEGIN
        INSERT INTO browser_history_fts(browser_history_fts, rowid, title, url, workspace_id)
        VALUES ('delete', old.rowid, old.title, old.url, old.workspace_id);
        INSERT INTO browser_history_fts(rowid, title, url, workspace_id)
        VALUES (new.rowid, new.title, new.url, new.workspace_id);
      END;

      CREATE TABLE IF NOT EXISTS browser_downloads (
        id TEXT PRIMARY KEY,
        sort_order INTEGER NOT NULL DEFAULT 0,
        payload_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `,
  },
  {
    version: 3,
    name: "expression_indexes_and_artifact_ttl",
    sql: `
      CREATE INDEX IF NOT EXISTS messages_thread_visible_ms
        ON messages(owner_id, thread_id, created_at DESC, id DESC)
        WHERE hidden_at IS NULL;

      CREATE INDEX IF NOT EXISTS proactive_closures_source
        ON proactive_closures(owner_id, json_extract(primary_record_json, '$.sourceId'));

      CREATE INDEX IF NOT EXISTS ledger_usage_preparation_scope
        ON ledger_usage(owner_id, json_extract(details_json, '$.preparationId'), created_at)
        WHERE json_extract(details_json, '$.preparationId') IS NOT NULL
           OR json_extract(details_json, '$.preparation') = 1;

      UPDATE artifacts
      SET expires_at = strftime('%Y-%m-%dT%H:%M:%fZ','now','+24 hours')
      WHERE thread_id IS NULL
        AND expires_at IS NULL
        AND deleting_at IS NULL
        AND NOT EXISTS (
          SELECT 1
          FROM messages m
          WHERE m.owner_id = artifacts.owner_id
            AND instr(m.attachments_json, artifacts.id) > 0
        );
    `,
  },
  {
    version: 4,
    name: "remaining_platform_tables",
    sql: `
      CREATE TABLE IF NOT EXISTS account_settings (
        owner_id TEXT PRIMARY KEY,
        theme TEXT NOT NULL DEFAULT 'system' CHECK (theme IN ('light','dark','system')),
        onboarding_completed INTEGER NOT NULL DEFAULT 0,
        usage_data INTEGER NOT NULL DEFAULT 0,
        usage_data_revision INTEGER NOT NULL DEFAULT 0,
        traces INTEGER NOT NULL DEFAULT 0,
        seen_surveys_json TEXT NOT NULL DEFAULT '[]',
        team_bots_notified INTEGER NOT NULL DEFAULT 0,
        team_bots_dismissed INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );

      CREATE TABLE IF NOT EXISTS model_connections (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        label TEXT NOT NULL DEFAULT '',
        base_url TEXT,
        encrypted_secret TEXT,
        config_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE INDEX IF NOT EXISTS model_connections_owner ON model_connections(owner_id, provider);

      CREATE TABLE IF NOT EXISTS model_settings (
        owner_id TEXT PRIMARY KEY,
        selected_json TEXT NOT NULL DEFAULT '{}',
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );

      CREATE TABLE IF NOT EXISTS app_connections (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        app_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'connected',
        credentials_ciphertext TEXT,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE INDEX IF NOT EXISTS app_connections_owner ON app_connections(owner_id, app_id);

      CREATE TABLE IF NOT EXISTS app_setup_completions (
        owner_id TEXT NOT NULL,
        app_id TEXT NOT NULL,
        completed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        PRIMARY KEY (owner_id, app_id)
      );

      CREATE TABLE IF NOT EXISTS app_setup_links (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        app_id TEXT NOT NULL,
        state_token TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );

      CREATE TABLE IF NOT EXISTS integration_events (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        app_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );

      CREATE TABLE IF NOT EXISTS discovered_connections (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        origin TEXT NOT NULL,
        server_name TEXT NOT NULL,
        transport_json TEXT NOT NULL,
        oauth_json TEXT,
        tools_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        UNIQUE(owner_id, origin)
      );

      CREATE TABLE IF NOT EXISTS discovered_connection_proposals (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        origin TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        proposal_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );

      CREATE TABLE IF NOT EXISTS onboarding_suggestions (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        suggestions_json TEXT NOT NULL DEFAULT '[]',
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );

      CREATE TABLE IF NOT EXISTS schedule_ideas (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        idea_json TEXT NOT NULL,
        dismissed INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );

      CREATE TABLE IF NOT EXISTS feedback_submissions (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        turn_id TEXT,
        payload_json TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'submitted',
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );

      CREATE TABLE IF NOT EXISTS analytics_task_categories (
        task_id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        category TEXT NOT NULL,
        classified_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );

      CREATE TABLE IF NOT EXISTS channel_sessions (
        owner_id TEXT PRIMARY KEY,
        revision INTEGER NOT NULL DEFAULT 0,
        state_json TEXT NOT NULL DEFAULT '{}',
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );

      CREATE TABLE IF NOT EXISTS channel_inbox (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        channel TEXT NOT NULL,
        external_id TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        received_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );

      CREATE TABLE IF NOT EXISTS channel_outbox (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        channel TEXT NOT NULL,
        recipient TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued',
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );

      CREATE TABLE IF NOT EXISTS chat_verification_submissions (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        turn_id TEXT,
        status TEXT NOT NULL,
        details_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );

      CREATE TABLE IF NOT EXISTS chat_verification_questions (
        id TEXT PRIMARY KEY,
        submission_id TEXT NOT NULL REFERENCES chat_verification_submissions(id) ON DELETE CASCADE,
        prompt TEXT NOT NULL,
        answer TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
    `,
  },
  {
    version: 5,
    name: "encrypted_mcp_connections",
    sql: `
      CREATE TABLE IF NOT EXISTS mcp_connections (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        name TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        auth_type TEXT NOT NULL CHECK (auth_type IN ('none','bearer','oauth')),
        credentials_ciphertext TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS mcp_connections_owner
        ON mcp_connections(owner_id, updated_at DESC);
    `,
  },
  {
    version: 6,
    name: "keep_out_rule_notes",
    sql: `
      ALTER TABLE keep_out_rules ADD COLUMN note TEXT NOT NULL DEFAULT '';
    `,
  },
  {
    version: 7,
    name: "keep_out_rule_strict",
    sql: `
      ALTER TABLE keep_out_rules ADD COLUMN strict INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    version: 8,
    name: "action_locator_cache",
    sql: `
      CREATE TABLE IF NOT EXISTS action_locator_cache (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        origin TEXT NOT NULL,
        path_pattern TEXT NOT NULL,
        intent_key TEXT NOT NULL,
        action_kind TEXT NOT NULL,
        role TEXT,
        name TEXT,
        selector TEXT,
        frame_id TEXT,
        hits INTEGER NOT NULL DEFAULT 0,
        misses INTEGER NOT NULL DEFAULT 0,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        last_used_at TEXT,
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        UNIQUE(owner_id, origin, path_pattern, intent_key, action_kind)
      );
      CREATE INDEX IF NOT EXISTS action_locator_cache_lookup
        ON action_locator_cache(owner_id, origin, path_pattern, intent_key);
    `,
  },
  {
    version: 9,
    name: "multi_chat_active_threads",
    sql: `
      DROP INDEX IF EXISTS threads_active_owner;
      UPDATE threads SET archived_at = NULL WHERE archived_at IS NOT NULL;
    `,
  },
  {
    version: 10,
    name: "memory_firewall_v2",
    sql: `
      ALTER TABLE memory_entries ADD COLUMN origin TEXT NOT NULL DEFAULT 'stated';
      ALTER TABLE memory_entries ADD COLUMN abstract TEXT;
      ALTER TABLE memory_entries ADD COLUMN sources_json TEXT NOT NULL DEFAULT '[]';
      ALTER TABLE memory_entries ADD COLUMN fact_json TEXT;
      ALTER TABLE memory_entries ADD COLUMN archive_reason TEXT;
      ALTER TABLE memory_entries ADD COLUMN superseded_by TEXT;
      ALTER TABLE memory_entries ADD COLUMN edited_at TEXT;
      ALTER TABLE memory_entries ADD COLUMN sensitive INTEGER NOT NULL DEFAULT 0;

      CREATE TABLE IF NOT EXISTS memory_reflect_cursor (
        owner_id TEXT PRIMARY KEY,
        last_created_at TEXT,
        last_message_id TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE INDEX IF NOT EXISTS memory_entries_owner_archived
        ON memory_entries(owner_id, archived_at, updated_at DESC);
    `,
  },
  {
    version: 11,
    name: "task_journal_dag",
    sql: `
      CREATE TABLE IF NOT EXISTS journal_runs (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        goal TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','done','partial','cancelled')),
        active_step_id TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE INDEX IF NOT EXISTS journal_runs_session_idx
        ON journal_runs(owner_id, session_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS journal_steps (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES journal_runs(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        title TEXT NOT NULL,
        description TEXT,
        depends_on_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','running','done','failed','unfinished','blocked')),
        attempts INTEGER NOT NULL DEFAULT 0,
        max_retries INTEGER NOT NULL DEFAULT 3,
        folded_summary TEXT,
        last_error TEXT,
        artifact_ids_json TEXT NOT NULL DEFAULT '[]',
        started_at TEXT,
        completed_at TEXT,
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE INDEX IF NOT EXISTS journal_steps_run_seq_idx
        ON journal_steps(run_id, seq ASC);
    `,
  },
  {
    version: 12,
    name: "memory_vectors_rag",
    sql: `
      CREATE TABLE IF NOT EXISTS memory_vectors (
        entry_id TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        dims INTEGER NOT NULL,
        scale REAL NOT NULL,
        vec_blob BLOB NOT NULL,
        content_hash TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        PRIMARY KEY (owner_id, entry_id)
      );
      CREATE INDEX IF NOT EXISTS memory_vectors_owner_idx
        ON memory_vectors(owner_id, updated_at DESC);
    `,
  },
  {
    version: 13,
    name: "temporal_knowledge_graph",
    sql: `
      CREATE TABLE IF NOT EXISTS kg_entities (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        canonical_key TEXT NOT NULL,
        type TEXT NOT NULL DEFAULT 'concept',
        name TEXT NOT NULL,
        summary TEXT,
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        UNIQUE(owner_id, canonical_key)
      );
      CREATE INDEX IF NOT EXISTS kg_entities_owner_idx
        ON kg_entities(owner_id, canonical_key);

      CREATE TABLE IF NOT EXISTS kg_edges (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        src_id TEXT NOT NULL REFERENCES kg_entities(id) ON DELETE CASCADE,
        rel TEXT NOT NULL,
        dst_id TEXT NOT NULL REFERENCES kg_entities(id) ON DELETE CASCADE,
        confidence REAL NOT NULL DEFAULT 0.9,
        valid_from TEXT NOT NULL,
        valid_to TEXT,
        source_entry_id TEXT,
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE INDEX IF NOT EXISTS kg_edges_owner_src_idx
        ON kg_edges(owner_id, src_id, valid_to);
      CREATE INDEX IF NOT EXISTS kg_edges_owner_dst_idx
        ON kg_edges(owner_id, dst_id, valid_to);
      CREATE INDEX IF NOT EXISTS kg_edges_source_entry_idx
        ON kg_edges(owner_id, source_entry_id);
    `,
  },
  {
    version: 14,
    name: "unify_owner_id_and_kg_provenance",
    sql: `
      ALTER TABLE kg_edges ADD COLUMN source_entry_ids_json TEXT NOT NULL DEFAULT '[]';
      UPDATE kg_edges
        SET source_entry_ids_json = CASE
          WHEN source_entry_id IS NOT NULL AND source_entry_id != '' THEN json_array(source_entry_id)
          ELSE '[]'
        END
        WHERE source_entry_ids_json = '[]';
      UPDATE OR IGNORE memory_vectors SET owner_id = 'owner-local' WHERE owner_id = 'local-owner';
      UPDATE OR IGNORE kg_entities SET owner_id = 'owner-local' WHERE owner_id = 'local-owner';
      UPDATE OR IGNORE kg_edges SET owner_id = 'owner-local' WHERE owner_id = 'local-owner';
    `,
  },
  {
    version: 15,
    name: "namespace_learned_skills_slugs",
    sql: `
      UPDATE OR IGNORE learned_skills
        SET slug = 'proc:' || slug
        WHERE json_extract(triggers_json, '$.kind') = 'procedure'
          AND slug NOT LIKE 'proc:%';
      UPDATE OR IGNORE learned_skills
        SET slug = 'recipe:' || slug
        WHERE json_extract(triggers_json, '$.kind') = 'semantic_recipe'
          AND slug NOT LIKE 'recipe:%';
      UPDATE OR IGNORE learned_skills
        SET slug = 'prompt:' || slug
        WHERE json_extract(triggers_json, '$.kind') = 'prompt_skill'
          AND slug NOT LIKE 'prompt:%';
      UPDATE OR IGNORE learned_skills
        SET slug = 'wf:' || slug
        WHERE COALESCE(json_extract(triggers_json, '$.kind'), 'script') = 'script'
          AND slug NOT LIKE 'wf:%'
          AND slug NOT LIKE 'proc:%'
          AND slug NOT LIKE 'recipe:%'
          AND slug NOT LIKE 'prompt:%';
      UPDATE OR IGNORE learned_skills
        SET owner_id = 'owner-local'
        WHERE owner_id IN ('local-owner', 'owner-default');
      DELETE FROM learned_skills
        WHERE owner_id IN ('local-owner', 'owner-default');
    `,
  },
];

export const LATEST_SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version;

function sha256(text: string): string {
  return crypto.createHash("sha256").update(text).digest("hex");
}

/**
 * Applies pending versioned SQLite migrations atomically and cleans up stale queued activity checks.
 */
export function runDatabaseMigrations(client: DatabaseClientPort): MigrationReport {
  return runTransactionSync(
    client,
    (tx) => {
      tx.exec(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          version INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          checksum TEXT NOT NULL,
          applied_at TEXT NOT NULL
        );
      `);

      const existingRows = tx.all<{ version: number; name: string; checksum: string }>(
        "SELECT version, name, checksum FROM schema_migrations ORDER BY version ASC",
      );
      const existingByVersion = new Map<number, { name: string; checksum: string }>();
      let previousVersion = 0;
      for (const row of existingRows) {
        existingByVersion.set(row.version, { name: row.name, checksum: row.checksum });
        if (row.version > previousVersion) previousVersion = row.version;
      }

      const applied: MigrationRecord[] = [];
      for (const migration of MIGRATIONS) {
        const digest = sha256(migration.sql);
        const already = existingByVersion.get(migration.version);
        if (already) {
          if (already.checksum !== digest) {
            if (migration.legacyChecksums?.includes(already.checksum)) {
              if (migration.version === 1) {
                tx.exec(`
                  DROP INDEX IF EXISTS approvals_memory_save;
                  CREATE INDEX IF NOT EXISTS approvals_memory_save
                    ON approvals(owner_id, source_message_id) WHERE action = 'vizzard_memory_save';
                `);
              }
              tx.run(
                "UPDATE schema_migrations SET checksum = ?, name = ? WHERE version = ?",
                digest,
                migration.name,
                migration.version,
              );
              continue;
            }
            throw new Error(
              `Schema migration checksum mismatch for v${migration.version} (${migration.name}).`,
            );
          }
          if (already.name !== migration.name) {
            tx.run(
              "UPDATE schema_migrations SET name = ? WHERE version = ?",
              migration.name,
              migration.version,
            );
          }
          continue;
        }
        tx.exec(migration.sql);
        const appliedAt = new Date().toISOString();
        tx.run(
          "INSERT INTO schema_migrations(version, name, checksum, applied_at) VALUES (?, ?, ?, ?)",
          migration.version,
          migration.name,
          digest,
          appliedAt,
        );
        applied.push({
          version: migration.version,
          name: migration.name,
          checksum: digest,
          appliedAt,
        });
      }

      const cleanup = tx.run(
        `UPDATE turns
         SET status = 'cancelled',
             finished_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
         WHERE source = 'event'
           AND source_id LIKE 'activity-check:%'
           AND status = 'queued'`,
      );

      const currentVersion =
        applied.length > 0 ? applied[applied.length - 1].version : previousVersion;

      return {
        previousVersion,
        currentVersion,
        applied,
        cleanedOrphanedActivityChecks: Number(cleanup.changes),
      };
    },
    "immediate",
  );
}
