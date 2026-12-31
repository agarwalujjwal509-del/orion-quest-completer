/*
 * Orion — Discord Quest Completer
 * Owner & Developer: narutoog
 * License: MIT
 */

(async () => {
    "use strict";

    /* ── config (Safe for users to edit) ────────────────────────── */

    const CONFIG = {
        NAME: "Orion",
        OWNER: "narutoog",
        VERSION: "v4.11.5",
        THEME: "#5865F2",             // discord blurple
        SUCCESS: "#3BA55C",
        WARN: "#faa61a",
        ERR: "#f04747",
        HIDE_ACTIVITY: false,           // hide "Playing ..." while quests run (turns Discord's own
                                        // showCurrentGame off for the duration, restores it after)
        PLAY_SESSION_TAIL_MIN: 0,       // minutes to keep a finished game quest's fake process
                                        // running (0 = finish instantly on 100% without extra wait)
        MAX_LOG_ITEMS: 80,              // UI log limit
        CONCURRENT_GAMES: 0,            // 0 = unlimited (run all game/activity quests simultaneously)
        CONCURRENT_VIDEOS: 0,           // 0 = unlimited (run all video quests simultaneously)
        RUN_ALL_SIMULTANEOUSLY: true,   // run all eligible quests in parallel at the same time
        SPEED_MULTIPLIER: 1.75,         // progress speed multiplier (1.75x speed)
        AUTO_CLAIM: true,               // attempt to auto-claim rewards on completion (manual if captcha)
        AUTO_START: false               // set true to skip the picker and start all quests immediately
    };

    /* ── internal system limits (DO NOT EDIT) ─────────────────── */

    const SYS = Object.freeze({
        MAX_TIME: 25 * 60 * 1000,       // hard abort per task (25 min)
        HEARTBEAT_GRACE: 90 * 1000,     // GAME/STREAM: give up if Discord sends no heartbeat
        MAX_TASK_FAILURES: 5,           // consecutive network failures
        MAX_RETRIES: 3,                 // 429/5xx transient error retries
        IS_DESKTOP: typeof window.DiscordNative !== 'undefined'
    });

    // mutable runtime state lives here, CONFIG stays read-only
    const RUNTIME = {
        running: true,
        cleanups: new Set(),            // tracks active event listeners for safe shutdown
        autoEnroll: true,               // whether to auto-enroll in quests before execution
        autoClaim: true,                // whether to try auto-claiming quest rewards
        playSound: false,               // whether to play an audio cue on quest completion
        randomDelay: false,             // whether to inject randomized 1-30min idle gaps between cycles
        runAll: CONFIG.RUN_ALL_SIMULTANEOUSLY,
        hideActivity: CONFIG.HIDE_ACTIVITY,
        speedMultiplier: CONFIG.SPEED_MULTIPLIER,
        playSessionTailMin: CONFIG.PLAY_SESSION_TAIL_MIN
    };

    /* ── audio cue ───────────────────────────────────────────────── */
    const Sound = {
        _ctx: null,
        play(type) {
            if (!RUNTIME.playSound) return;
            try {
                const Ctx = window.AudioContext || window.webkitAudioContext;
                if (!Ctx) return;
                // reuse one context; Chromium caps ~6 concurrent AudioContexts and a long
                // run with sound on would otherwise hit the cap and go silently dead.
                if (!this._ctx || this._ctx.state === 'closed') this._ctx = new Ctx();
                const ctx = this._ctx;
                const o = ctx.createOscillator();
                const g = ctx.createGain();
                o.connect(g); g.connect(ctx.destination);
                o.type = 'sine';
                const t0 = ctx.currentTime;
                if (type === 'done') {
                    // C5 E5 G5 arpeggio
                    o.frequency.setValueAtTime(523.25, t0);
                    o.frequency.setValueAtTime(659.25, t0 + 0.12);
                    o.frequency.setValueAtTime(783.99, t0 + 0.24);
                    g.gain.setValueAtTime(0.55, t0);
                    g.gain.exponentialRampToValueAtTime(0.001, t0 + 0.55);
                    o.start(t0); o.stop(t0 + 0.6);
                } else {
                    o.frequency.value = 880; // A5
                    g.gain.setValueAtTime(0.45, t0);
                    g.gain.exponentialRampToValueAtTime(0.001, t0 + 0.18);
                    o.start(t0); o.stop(t0 + 0.2);
                }
            } catch (_) { }
        }
    };

    /* ── OAuth consent gate ──────────────────────────────────────
       Shown before the ACHIEVEMENT bypass OAuth-authorizes a quest's
       app on the user's account. Per-app, per-run, in-memory only and
       never persisted, so it can't silently authorize forever. Default
       decline: Cancel / Esc / backdrop / 60s idle all resolve false, so
       an AFK user never authorizes anything. CSP-safe (addEventListener,
       app name via textContent so it can't inject markup).
       Serialized via _queue so parallel achievement quests never stack modals.
    ── ── ── ── ── ── ── ── ── ── ── ── ── ── ── ── ── ── ── ── ── */
    const Consent = {
        _granted: new Set(),
        _queue: Promise.resolve(),
        TIMEOUT: 60000,
        SCOPES: ['identify', 'applications.commands', 'applications.entitlements'],
        ask(appId, appName) {
            const runPrompt = () => {
                if (!RUNTIME.running) return Promise.resolve(false);
                if (this._granted.has(appId)) return Promise.resolve(true);
                return new Promise(resolve => {
                    const ov = document.createElement('div');
                    ov.id = 'orion-consent';
                    ov.style.cssText = 'position:fixed;inset:0;z-index:1002;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.68);backdrop-filter:blur(3px);font-family:var(--font-primary,sans-serif);';
                    ov.innerHTML = `<div style="width:420px;max-width:92vw;background:var(--background-base-low,var(--background-primary,#1e1f22));border:1px solid var(--border-subtle,rgba(255,255,255,0.1));border-radius:12px;box-shadow:0 16px 40px rgba(0,0,0,0.5);color:var(--text-default,#dbdee1);overflow:hidden;">
                        <div style="padding:14px 16px;background:var(--background-mod-muted,rgba(255,255,255,0.04));border-bottom:1px solid var(--border-subtle,rgba(255,255,255,0.08));font-weight:700;color:var(--text-strong,#ffffff);">Authorize application?</div>
                        <div style="padding:16px;font-size:13px;line-height:1.5;">
                            <div>To complete this achievement quest, Orion needs to OAuth-authorize this app on your Discord account:</div>
                            <div id="oc-app" style="font-weight:700;color:var(--text-strong,#ffffff);margin:6px 0;"></div>
                            <div style="color:var(--text-muted,#949ba4);">Scopes requested:</div>
                            <ul id="oc-scopes" style="margin:4px 0 10px;padding-left:18px;color:var(--text-muted,#949ba4);"></ul>
                            <div style="color:var(--text-feedback-warning,#faa61a);">The app's backend receives a real authorization code. Orion revokes the grant immediately after the quest is marked complete. Discord enforcement against quest automation can affect the whole account.</div>
                            <label style="display:flex;gap:8px;align-items:center;margin-top:12px;font-size:12px;color:var(--text-muted,#949ba4);">
                                <input type="checkbox" id="oc-remember" class="native-cb"> Don't ask again for this app this session</label>
                        </div>
                        <div style="display:flex;gap:10px;padding:12px 16px;border-top:1px solid var(--border-subtle,rgba(255,255,255,0.08));">
                            <button id="oc-no" class="quest-pick-btn deselect" style="flex:1;">Cancel</button>
                            <button id="oc-yes" class="quest-pick-btn start" style="flex:1;">Authorize</button>
                        </div></div>`;
                    document.body.appendChild(ov);
                    ov.querySelector('#oc-app').textContent = appName ? `${appName} (${appId})` : `App ${appId}`;
                    const ul = ov.querySelector('#oc-scopes');
                    this.SCOPES.forEach(s => { const li = document.createElement('li'); li.textContent = s; ul.appendChild(li); });
                    let done = false;
                    const finish = v => {
                        if (done) return; done = true;
                        clearTimeout(timer); document.removeEventListener('keydown', onKey);
                        if (v && ov.querySelector('#oc-remember').checked) this._granted.add(appId);
                        ov.remove(); resolve(v);
                    };
                    const onKey = e => { if (e.key === 'Escape') finish(false); };
                    ov.querySelector('#oc-yes').addEventListener('click', () => finish(true));
                    ov.querySelector('#oc-no').addEventListener('click', () => finish(false));
                    ov.addEventListener('mousedown', e => { if (e.target === ov) finish(false); });
                    document.addEventListener('keydown', onKey);
                    const timer = setTimeout(() => finish(false), this.TIMEOUT);
                });
            };
            const next = this._queue.then(runPrompt, runPrompt);
            this._queue = next.catch(() => false);
            return next;
        }
    };

    const ICONS = Object.freeze({
        OPT: `<svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor"><path d="M10.56 1.1c-.46.05-.7.53-.64.98.18 1.16-.19 2.2-.98 2.53-.8.33-1.79-.15-2.49-1.1-.27-.36-.78-.52-1.14-.24-.77.59-1.45 1.27-2.04 2.04-.28.36-.12.87.24 1.14.96.7 1.43 1.7 1.1 2.49-.33.8-1.37 1.16-2.53.98-.45-.07-.93.18-.99.64a11.1 11.1 0 0 0 0 2.88c.06.46.54.7.99.64 1.16-.18 2.2.19 2.53.98.33.8-.14 1.79-1.1 2.49-.36.27-.52.78-.24 1.14.59.77 1.27 1.45 2.04 2.04.36.28.87.12 1.14-.24.7-.95 1.7-1.43 2.49-1.1.8.33 1.16 1.37.98 2.53-.07.45.18.93.64.99a11.1 11.1 0 0 0 2.88 0c.46-.06.7-.54.64-.99-.18-1.16.19-2.2.98-2.53.8-.33 1.79.14 2.49 1.1.27.36.78.52 1.14.24.77-.59 1.45-1.27 2.04-2.04.28-.36.12-.87-.24-1.14-.96-.7-1.43-1.7-1.1-2.49.33-.8 1.37-1.16 2.53-.98.45.07.93-.18.99-.64a11.1 11.1 0 0 0 0-2.88c-.06-.46-.54-.7-.99-.64-1.16.18-2.2-.19-2.53-.98-.33-.8.14-1.79 1.1-2.49.36-.27.52-.78.24-1.14a11.07 11.07 0 0 0-2.04-2.04c-.36-.28-.87-.12-1.14.24-.7.96-1.7 1.43-2.49 1.1-.8-.33-1.16-1.37-.98-2.53.07-.45-.18-.93-.64-.99a11.1 11.1 0 0 0-2.88 0ZM16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z"/></svg>`,
        BOLT: `<svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor"><path d="M11 21h-1l1-7H7.5c-.58 0-.57-.32-.29-.62L14.5 3h1l-1 7h3.5c.58 0 .57.32.29.62L11 21z"/></svg>`,
        VIDEO: `<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M10 16.5l6-4.5-6-4.5v9zM12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm0 18c-4.41 0-8-3.59-8-8s3.59-8 8-8 8 3.59 8 8-3.59 8-8 8z"/></svg>`,
        GAME: `<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M21 6H3c-1.1 0-2 .9-2 2v8c0 1.1.9 2 2 2h18c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2zm-10 7H8v3H6v-3H3v-2h3V8h2v3h3v2zm4.5 2c-.83 0-1.5-.67-1.5-1.5s.67-1.5 1.5-1.5 1.5.67 1.5 1.5-.67 1.5-1.5 1.5zm4-3c-.83 0-1.5-.67-1.5-1.5S18.67 9 19.5 9s1.5.67 1.5 1.5-.67 1.5-1.5 1.5z"/></svg>`,
        STREAM: `<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M17 10.5V7c0-.55-.45-1-1-1H4c-.55 0-1 .45-1 1v10c0 .55.45 1 1 1h12c.55 0 1-.45 1-1v-3.5l4 4v-11l-4 4z"/></svg>`,
        ACTIVITY: `<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm0 14.5c-2.49 0-4.5-2.01-4.5-4.5S9.51 7.5 12 7.5s4.5 2.01 4.5 4.5-2.01 4.5-4.5 4.5zm0-5.5c-.55 0-1 .45-1 1s.45 1 1 1 1-.45 1-1-.45-1-1-1z"/></svg>`,
        CHECK: `<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg>`,
        CLOCK: `<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M11.99 2C6.47 2 2 6.48 2 12s4.47 10 9.99 10C17.52 22 22 17.52 22 12S17.52 2 11.99 2zM12 20c-4.42 0-8-3.58-8-8s3.58-8 8-8 8 3.58 8 8-3.58 8-8 8z"/><path d="M12.5 7H11v6l5.25 3.15.75-1.23-4.5-2.67z"/></svg>`,
        STOP: `<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M6 6h12v12H6z"/></svg>`,
        LOGS: `<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M3 5h18v2H3V5zm0 6h18v2H3v-2zm0 6h12v2H3v-2z"/></svg>`,
        CLOSE: `<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>`,
        RETRY: `<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><path d="M17.65 6.35A7.958 7.958 0 0 0 12 4c-4.42 0-7.99 3.58-7.99 8s3.57 8 7.99 8c3.73 0 6.84-2.55 7.73-6h-2.08A5.99 5.99 0 0 1 12 18c-3.31 0-6-2.69-6-6s2.69-6 6-6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z"/></svg>`,
        BACK: `<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20v-2z"/></svg>`,
        SEARCH: `<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M15.5 14h-.79l-.28-.27A6.471 6.471 0 0 0 16 9.5 6.5 6.5 0 1 0 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z"/></svg>`
    });

    const CONST = Object.freeze({
        ID: "1412491570820812933",  // blacklisted quest, known to break enrollment
        EVT: Object.freeze({
            HEARTBEAT: "QUESTS_SEND_HEARTBEAT_SUCCESS",
            // Discord dispatches this when its own heartbeat POST fails, carrying the error and
            // the quest id. Without it a failed beat is indistinguishable from silence, which is
            // how a single transient error used to end a game quest 90s later (issue #74).
            HEARTBEAT_FAIL: "QUESTS_SEND_HEARTBEAT_FAILURE",
            GAME: "RUNNING_GAMES_CHANGE",
            RPC: "LOCAL_ACTIVITY_UPDATE"
        })
    });

    // Replace stale, finished, or cross-account instances automatically when re-pasted
    if (window.orionLock) {
        const ctl = window.__orionCtl;
        const existingUI = document.getElementById('orion-ui');
        if (!existingUI || ctl?.idle || ctl?.isAccountChanged?.()) {
            try { ctl?.stopImmediate?.(); } catch (_) { }
            window.orionLock = false;
        } else {
            existingUI.style.display = 'flex';
            return console.warn(`[${CONFIG.NAME}] Already running for the current account.`);
        }
    }
    window.orionLock = true;

    /* ── util ──────────────────────────────────────────────────── */

    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const rnd = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;

    // Escape server-controlled strings before they touch innerHTML. Quest and reward names
    // come from Discord API fields (questName, reward name) and can carry markup; a crafted
    // title like "><img src=x onerror=...> would otherwise inject into the dashboard DOM,
    // the exact inline-injection Discord's CSP exists to stop.
    const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

    // expiresAt is occasionally missing/malformed mid-rollout. new Date(undefined) is NaN and
    // `NaN > now` is always false, which would silently drop the quest with no log. Treat an
    // unparseable expiry as "not expired" so we attempt the quest instead of hiding it.
    // Discord keeps its own expiry verdict in QuestStore, refreshed on every user-status update
    // and rearmed by a timer, and its default when it has no entry is NOT expired. Ask it first
    // and only fall back to reading the timestamp ourselves.
    const notExpired = q => {
        try {
            const store = Mods.QuestStore;
            if (typeof store?.isQuestExpired === 'function') return store.isQuestExpired(q.id) !== true;
        } catch (_) { /* fall through to the timestamp */ }
        const e = new Date(q.config?.expiresAt ?? 0).getTime();
        return Number.isNaN(e) || e > Date.now();
    };

    // Orbs a quest pays out, as { orbs, premium }, or null when it pays none. Every reward entry
    // is summed. The quantity sits on the entry and a quest can list several, so reading
    // rewards[0] reports no Orbs at all for a quest that lists an in-game item first.
    // premiumOrbQuantity is the figure for an account Discord boosts (Nitro or Xbox Game Pass)
    // and is sometimes absent or equal, so it falls back to the base number rather than being
    // multiplied here.
    const orbReward = config => {
        const rewards = config?.rewardsConfig?.rewards;
        if (!Array.isArray(rewards)) return null;
        const amount = v => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

        let orbs = 0, premium = 0;
        for (const r of rewards) {
            const base = amount(r?.orbQuantity);
            if (!base) continue;
            orbs += base;
            premium += amount(r?.premiumOrbQuantity) || base;
        }
        return orbs > 0 ? { orbs, premium } : null;
    };

    // Whether Discord pays this account the premium figure. Discord's own quest card decides
    // with canUseMoreQuestOrbs on its premium feature module, which covers Nitro and Xbox Game
    // Pass alike, so the same function is called with the signed-in user. When the module is
    // missing or the call throws the answer is false and the base figure is shown, since
    // under-promising is the safe side for a number used to pick what to farm.
    const canUseMoreQuestOrbs = () => {
        try {
            const user = Mods.UserStore?.getCurrentUser?.();
            return user != null && Mods.Premium?.canUseMoreQuestOrbs?.(user) === true;
        } catch {
            return false;
        }
    };

    // The figure the account will receive, so a total built from these sits on the same side
    // as the per-quest numbers it sums.
    const orbPayout = (reward, boosted) => (reward ? (boosted ? reward.premium : reward.orbs) : 0);

    const fmtOrbs = (reward, boosted) => (reward ? `${orbPayout(reward, boosted)} Orbs` : '');

    // The Orb balance Discord reports for the account, or null for anything that is not a whole
    // non-negative number. Zero is a real balance and is kept, unlike a payout of zero.
    const orbBalance = v => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null);

    // Orbs on the account. VirtualCurrencyStore holds the figure Discord's own Orb pill shows
    // once the client has fetched it, so that is read first. Discord keeps it current itself:
    // the gateway pushes VIRTUAL_CURRENCY_BALANCE_UPDATE into it and LOGIN_SUCCESS clears it,
    // so a number there belongs to the account of the last login. Before then it is null and one
    // GET of the balance endpoint fills it in. Nothing polls; this runs once when the picker opens.
    // The store clears on LOGIN_SUCCESS and not on LOGOUT, so between the two it still holds the
    // old number. The read stops first when no account is signed in, which covers that gap and
    // the GET alike. The GET is also checked on both sides of the await, and a switch in between
    // discards the response.
    const readOrbBalance = async () => {
        const account = Mods.UserStore?.getCurrentUser?.()?.id ?? null;
        if (!account) throw new Error('no account is signed in');
        const store = Mods.OrbStore;
        const stored = orbBalance(store?.getCurrentBalance?.() ?? store?.balance);
        if (stored !== null) return stored;
        const res = await Mods.API.get({ url: '/users/@me/virtual-currency/balance' });
        const after = Mods.UserStore?.getCurrentUser?.()?.id ?? null;
        if (after !== account) throw new Error('the account changed during the read');
        return orbBalance(res?.body?.balance);
    };

    // The server-sealed attribution blob Discord echoes back when enrolling in or claiming a
    // quest. The server issues it per quest and ships it with the quest list; the client
    // returns it unmodified. Orion sent neither sealed field, so every enrollment and claim it
    // made lacked something present on every request the real client sends. Nothing is forged
    // here: this is the server's own value going back where it came from.
    const sealedFor = questId => {
        try { return Mods.QuestStore?.getQuest?.(questId)?.trafficMetadataSealed ?? null; }
        catch (_) { return null; }
    };

    // When Discord has blocked quest enrollment for this account, as a Date, otherwise null.
    // `QuestStore.questEnrollmentBlockedUntil` comes from the same `/quests/@me` response the
    // client already fetches, so reading it costs nothing and adds no request. A block is the
    // clearest signal Discord gives that it has taken an interest in the account, and carrying
    // on through it is both futile and the worst available response to it.
    // Console task keys. Discord groups them as CONSOLE and no desktop client can drive them.
    const CONSOLE_ONLY_KEYS = new Set(['PLAY_ON_XBOX', 'PLAY_ON_PLAYSTATION']);

    // The task table comes out of Discord's own store, which hands some payloads back as a Map.
    // Indexing one of those with [] reads undefined and looks like a quest with no tasks, so
    // every read of it goes through these two.
    const taskKeys = (tasks) => (tasks instanceof Map ? [...tasks.keys()] : Object.keys(tasks ?? {}));
    const taskAt = (tasks, key) => (tasks instanceof Map ? tasks.get(key) : tasks?.[key]);

    // Discord's current taskConfigV2 is authoritative when it carries tasks. Some payloads keep
    // the legacy taskConfig beside it, and nullish-coalescing legacy first routes the quest
    // through stale task/app metadata, which is how this script and the plugin could reach
    // different answers about the same quest. Same rule as selectQuestTaskConfig in
    // questConfig.ts, which has regression tests for it.
    const selectTaskConfig = (config) => {
        const current = config?.taskConfigV2;
        if (taskKeys(current?.tasks).length > 0) return current;
        const legacy = config?.taskConfig;
        if (taskKeys(legacy?.tasks).length > 0) return legacy;
        return current ?? legacy ?? null;
    };

    // Task keys Discord validates somewhere this script cannot reach, mapped to why.
    // ACHIEVEMENT_IN_GAME is not ACHIEVEMENT_IN_ACTIVITY: no embedded activity, no discordsays
    // backend to report progress to, so the bypass has nothing to authorize against. The quest
    // wants an achievement inside the retail game with the game linked to the account.
    const UNAUTOMATABLE_KEYS = new Map([
        ['ACHIEVEMENT_IN_GAME', 'That needs the game linked to your account and an achievement earned inside the game itself, which nothing running in Discord can do for you.']
    ]);

    /*
     * Why this client cannot drive a quest, as the sentence to log, or null when it can drive it.
     *
     * The loop used to answer this with five separate guards, four of which logged and returned
     * without adding the quest to `Tasks.skipped`. The active filter reads that set, so those four
     * handed the same quest back on the next cycle and the run looped on it until the user
     * stopped it (issue #78). Answering in one place keeps the decision and the marking together,
     * so a new reason cannot be added without the caller skipping the quest.
     *
     * Every reason is permanent for the life of a run: the task config, the desktop-ness of the
     * client and the target do not change while Orion runs, and a fresh start re-reads all three.
     */
    const questBlocker = ({ name, hasTaskConfig, keys, typeData, isDesktop }) => {
        if (!hasTaskConfig) return `"${name}" has no usable task config, so there is nothing to drive.`;

        if (!typeData) {
            if (!keys.length) return `"${name}" lists no tasks at all, so there is nothing to drive.`;
            if (keys.every(k => CONSOLE_ONLY_KEYS.has(k))) return `"${name}" is console-only (${keys.join(', ')}), so no desktop client can run it.`;

            // The reason belongs to one key, so a quest carrying several says which one it
            // explains rather than attaching the sentence to the whole list.
            const named = keys.find(k => UNAUTOMATABLE_KEYS.has(k));
            if (named) {
                return keys.length === 1
                    ? `"${name}" offers only ${named}. ${UNAUTOMATABLE_KEYS.get(named)}`
                    : `"${name}" offers ${keys.join(', ')}, and none of them run here. The one we know about is ${named}. ${UNAUTOMATABLE_KEYS.get(named)}`;
            }

            return `"${name}" uses an unsupported task type (${keys.join(', ')}).`;
        }

        const { type, target, appId } = typeData;

        if (!isDesktop && (type === 'GAME' || type === 'STREAM')) return `"${name}" needs the desktop app for its ${type} task.`;
        if (target <= 0) return `"${name}" has an invalid target (${target}).`;
        // GAME/STREAM impersonate a specific application. Without a real id the fake process is
        // unidentifiable and Discord silently never counts it, so skip rather than run a task
        // that cannot finish (issue #43).
        if ((type === 'GAME' || type === 'STREAM') && !appId) return `"${name}" has no application id in its config, so the game cannot be spoofed.`;

        return null;
    };

    /*
     * What happened to a quest, recorded where the run decides it. Completed wins over an earlier
     * blocked or failed: a quest this client could not drive and the user then finished by hand is
     * finished, and must not be counted in both columns.
     */
    const recordOutcome = (outcomes, id, outcome) => {
        if (outcomes.get(id) === 'completed') return;
        outcomes.set(id, outcome);
    };

    /*
     * The wrap-up for a run with nothing left to do. failTask puts a quest in the skipped set as
     * surely as questBlocker does, so a run whose only quest died in a handler used to empty the
     * active list and announce that every quest was completed, with the done sound.
     */
    const summarizeRun = (outcomes) => {
        let finished = 0, blocked = 0, failed = 0;
        for (const outcome of outcomes.values()) {
            if (outcome === 'completed') finished++;
            else if (outcome === 'blocked') blocked++;
            else failed++;
        }

        if (!blocked && !failed) return { finished, blocked, failed, line: 'All available quests are completed!', playDone: true };

        const parts = [];
        if (finished) parts.push(`${finished} quest(s) finished`);
        if (blocked) parts.push(`${blocked} skipped because this client cannot drive them`);
        if (failed) parts.push(`${failed} failed`);
        return { finished, blocked, failed, line: `Nothing left to run. ${parts.join(', ')}.`, playDone: finished > 0 };
    };

    const futureDate = (raw) => {
        try {
            if (!raw) return null;
            const when = raw instanceof Date ? raw : new Date(raw);
            return Number.isNaN(when.getTime()) || when.getTime() <= Date.now() ? null : when;
        } catch (_) { return null; }
    };

    const enrollmentBlockedUntil = () => futureDate(Mods.QuestStore?.questEnrollmentBlockedUntil);

    // Discord returns this beside questEnrollmentBlockedUntil on the quest list fetch and its own
    // client refuses to start any unfinished quest while it is set. Enrollment being blocked stops
    // new quests; access being suspended stops everything.
    const questAccessSuspendedUntil = () => {
        const store = Mods.QuestStore;
        if (!store) return null;
        const explicit = futureDate(store.questAccessSuspendedUntil);
        if (explicit) return explicit;
        return store.isQuestAccessSuspended === true ? new Date(0) : null;
    };

    // Discord joins stream key parts with a colon and the trailing component is the stream
    // owner: `call:<channelId>:<ownerId>` for a DM, `guild:<guildId>:<channelId>:<ownerId>`
    // for a guild voice channel, and its decoder reads them back in that order. This used to
    // build `call:<channelId>:<rnd(1000,9999)>`, which put a four digit number where a user
    // snowflake belongs and used the DM prefix even for a guild channel.
    const buildStreamKey = () => {
        try {
            const ownerId = Mods.UserStore?.getCurrentUser?.()?.id;
            if (!ownerId) return null;

            const dm = Mods.ChanStore?.getSortedPrivateChannels()?.[0]?.id;
            if (dm) return `call:${dm}:${ownerId}`;

            for (const g of Object.values(Mods.GuildChanStore?.getAllGuilds() ?? {})) {
                const vc = g?.VOCAL?.[0]?.channel;
                const guildId = vc?.guild_id ?? g?.id;
                if (vc?.id && guildId) return `guild:${guildId}:${vc.id}:${ownerId}`;
            }
            return null;
        } catch (e) {
            Logger.log(`[Task] Stream key lookup error: ${e.message}`, 'debug');
            return null;
        }
    };

    /* ── error classification ─────────────────────────────────── */
    // Traffic uses this to decide: retry, skip, or propagate.
    // 429/5xx = transient → backoff & retry.  4xx = permanent → skip quest.

    const ErrorHandler = {
        RETRYABLE: new Set([429, 500, 502, 503, 504, 408]),
        CLIENT_ERRORS: new Set([400, 403, 404, 409, 410]),

        classify(error) {
            const status = error?.status ?? error?.statusCode;
            return {
                isRetryable: this.RETRYABLE.has(status),
                isClientError: this.CLIENT_ERRORS.has(status),
                status,
                message: error?.message ?? error?.body?.message ?? `HTTP ${status ?? 'UNKNOWN'}`
            };
        },

        // 404 = quest removed server-side, 403 = region/permission, 410 = gone
        isSkippableQuest(error) {
            const status = error?.status;
            return status === 404 || status === 403 || status === 410;
        }
    };

    /* ── UI + logger ────────────────────────────────────────────
       Injects a draggable dashboard into Discord's DOM.
       Doubles as task-state store with in-place progress patching.
    ── ── ── ── ── ── ── ── ── ── ── ── ── ── ── ── ── ── ── ── */

    const Logger = {
        root: null, tasks: new Map(), questMeta: new Map(), tickerId: null, _hotkey: null,
        activeFilter: 'ALL', logsOpen: true, optionsOpen: false,

        init() {
            const oldUI = document.getElementById('orion-ui'); if (oldUI) oldUI.remove();
            const oldStyle = document.getElementById('orion-styles'); if (oldStyle) oldStyle.remove();

            const style = document.createElement('style');
            style.id = 'orion-styles';
            style.innerHTML = `
                @keyframes orionSlideIn { from { transform: translateY(-16px) scale(0.98); opacity: 0; } to { transform: translateY(0) scale(1); opacity: 1; } }
                @keyframes orionFadeOut { from { opacity: 1; transform: scale(1); } to { opacity: 0; transform: scale(0.96); margin: 0; padding: 0; height: 0; border: none; } }
                @keyframes orionPulse { 0%, 100% { opacity: 1; transform: scale(1); } 50% { opacity: 0.45; transform: scale(0.85); } }
                @keyframes orionShimmer { 0% { background-position: 200% 0; } 100% { background-position: -200% 0; } }

                #orion-ui {
                    position: fixed; top: 28px; left: auto; right: 20px;
                    width: 420px; max-width: calc(100vw - 24px); max-height: 76vh;
                    background: var(--background-base-low, var(--background-primary, #1e1f22));
                    color: var(--text-default, var(--text-normal, #dbdee1));
                    border: 1px solid var(--border-subtle, rgba(255,255,255,0.08));
                    border-radius: 12px;
                    box-shadow: 0 18px 42px rgba(0, 0, 0, 0.55), 0 0 0 1px rgba(88, 101, 242, 0.14);
                    z-index: 1001; font-family: var(--font-primary, 'gg sans', sans-serif);
                    overflow: hidden; animation: orionSlideIn 0.24s cubic-bezier(0.2, 0.8, 0.2, 1);
                    display: flex; flex-direction: column; box-sizing: border-box;
                    user-select: none; -webkit-app-region: no-drag;
                }
                #orion-ui.collapsed #orion-body,
                #orion-ui.collapsed #orion-options-drawer,
                #orion-ui.collapsed #orion-logs-wrap { display: none !important; }

                #orion-head {
                    padding: 11px 14px;
                    background: linear-gradient(180deg, rgba(88,101,242,0.12) 0%, var(--background-mod-muted, var(--background-secondary, #2b2d31)) 100%);
                    flex: 0 0 auto; display: flex; justify-content: space-between; align-items: center; gap: 8px;
                    border-bottom: 1px solid var(--border-subtle, rgba(255,255,255,0.08)); cursor: grab;
                }
                #orion-head.dragging { cursor: grabbing; background: var(--control-secondary-background-default, #313338); }
                #orion-title-wrap { display: flex; flex-direction: column; min-width: 0; gap: 2px; }
                #orion-title { font-weight: 800; font-size: 14px; color: var(--text-strong, var(--header-primary, #ffffff)); display: flex; align-items: center; gap: 6px; letter-spacing: 0.2px; }
                #orion-title svg { color: #5865F2; flex-shrink: 0; }
                .orion-subline { display: flex; align-items: center; gap: 6px; font-size: 10px; color: var(--text-muted, #949ba4); font-weight: 600; }
                .dev-credit { color: #a5b4fc; font-weight: 700; }
                .mode-pill {
                    font-size: 9px; font-weight: 800; letter-spacing: 0.5px; text-transform: uppercase;
                    padding: 1px 6px; border-radius: 999px;
                    background: rgba(88, 101, 242, 0.2); color: #99aaf9; border: 1px solid rgba(88, 101, 242, 0.35);
                }
                .mode-pill.safe { background: rgba(250, 166, 26, 0.16); color: #faa61a; border-color: rgba(250, 166, 26, 0.35); }

                #orion-controls { display: flex; gap: 6px; align-items: center; flex-shrink: 0; }
                .ctrl-btn {
                    cursor: pointer; transition: 0.15s ease; display: inline-flex; align-items: center; justify-content: center;
                    gap: 4px; border-radius: 6px; padding: 4px 7px; font-size: 11px; font-weight: 700;
                    color: var(--text-muted, #949ba4); background: rgba(255,255,255,0.04);
                    border: 1px solid rgba(255,255,255,0.06);
                }
                .ctrl-btn:hover { color: var(--text-strong, #ffffff); background: rgba(255,255,255,0.1); }
                .ctrl-btn.active { color: #ffffff; background: rgba(88, 101, 242, 0.28); border-color: rgba(88, 101, 242, 0.55); }
                .ctrl-stop {
                    padding: 4px 8px; background: rgba(240, 71, 71, 0.12);
                    border-color: rgba(240, 71, 71, 0.45); color: #f87171;
                }
                .ctrl-stop:hover { background: #da373c; border-color: #da373c; color: #fff; }

                #orion-body {
                    flex: 1 1 auto; padding: 12px; min-height: 0;
                    overflow: hidden; display: flex; flex-direction: column; gap: 10px;
                }
                #orion-picker-form { display: flex; flex-direction: column; min-height: 0; flex: 1 1 auto; gap: 10px; }

                #orion-options-drawer {
                    flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 12px;
                    display: flex; flex-direction: column; gap: 10px;
                }
                .opts-head { display: flex; align-items: center; justify-content: space-between; padding-bottom: 6px; border-bottom: 1px solid var(--border-subtle, rgba(255,255,255,0.08)); }
                .opts-back-btn {
                    display: inline-flex; align-items: center; gap: 5px; padding: 4px 9px;
                    border-radius: 6px; border: 1px solid var(--border-subtle, rgba(255,255,255,0.1));
                    background: var(--control-secondary-background-default, #2b2d31);
                    color: var(--text-default, #dbdee1); font-size: 11px; font-weight: 700; cursor: pointer; font-family: inherit;
                }
                .opts-back-btn:hover { filter: brightness(1.15); }
                .opts-title { font-size: 12px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.5px; color: var(--text-strong, #ffffff); }

                #orion-logs-wrap {
                    flex: 0 0 auto; display: flex; flex-direction: column;
                    background: var(--background-base-lower, var(--background-tertiary, #111214));
                    border-top: 1px solid var(--border-subtle, rgba(255,255,255,0.08));
                }
                .logs-bar {
                    display: flex; justify-content: space-between; align-items: center;
                    padding: 4px 12px; font-size: 10px; font-weight: 800; letter-spacing: 0.5px;
                    color: var(--text-muted, #949ba4); border-bottom: 1px solid rgba(255,255,255,0.04);
                }
                .logs-clear {
                    background: none; border: none; color: var(--text-muted, #949ba4); font-size: 10px;
                    font-weight: 700; cursor: pointer; padding: 1px 4px; font-family: inherit;
                }
                .logs-clear:hover { color: var(--text-strong, #fff); }
                #orion-logs { padding: 8px 12px; font-family: 'Consolas', 'Monaco', monospace; font-size: 11px; height: 105px; overflow-y: auto; scroll-behavior: smooth; }
                .log-item { margin-bottom: 4px; display: flex; gap: 8px; line-height: 1.35; }
                .log-ts { opacity: 0.48; min-width: 50px; font-size: 10px; flex-shrink: 0; }
                .c-info { color: var(--text-feedback-info, #99aaf9); } .c-success { color: var(--text-feedback-positive, #4ade80); } .c-err { color: var(--text-feedback-critical, #f87171); } .c-warn { color: var(--text-feedback-warning, #fbbf24); } .c-debug { color: #949ba4; }

                #orion-ui ::-webkit-scrollbar { width: 5px; height: 5px; }
                #orion-ui ::-webkit-scrollbar-track { background: transparent; }
                #orion-ui ::-webkit-scrollbar-thumb { background: var(--scrollbar-auto-scrollbar-color-thumb, rgba(255,255,255,0.18)); border-radius: 4px; }

                /* ── Dashboard Summary Bar ── */
                .orion-summary {
                    display: flex; flex-direction: column; gap: 8px; flex-shrink: 0;
                    padding: 10px 11px; border-radius: 8px;
                    background: var(--background-mod-muted, var(--background-secondary, #2b2d31));
                    border: 1px solid var(--border-subtle, rgba(255,255,255,0.07));
                }
                .summary-top { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; }
                .summary-pills { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
                .stat-pill {
                    display: inline-flex; align-items: center; gap: 5px; font-size: 10px; font-weight: 700;
                    padding: 2px 7px; border-radius: 999px; background: rgba(255,255,255,0.06); color: var(--text-default, #dbdee1);
                }
                .stat-dot { width: 6px; height: 6px; border-radius: 50%; background: #5865F2; }
                .stat-dot.run { background: #38bdf8; animation: orionPulse 1.5s infinite; }
                .stat-dot.queue { background: #fbbf24; }
                .stat-dot.done { background: #4ade80; }
                .stat-dot.fail { background: #f87171; }
                .summary-overall-pct { font-size: 11px; font-weight: 800; color: var(--text-strong, #fff); }
                .summary-bar-track { height: 5px; width: 100%; border-radius: 999px; background: rgba(255,255,255,0.08); overflow: hidden; }
                .summary-bar-fill { height: 100%; border-radius: 999px; background: linear-gradient(90deg, #5865F2, #3BA55C); transition: width 0.35s ease; }
                .summary-bottom { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
                .dash-tabs { display: flex; gap: 4px; }
                .dash-tab {
                    border: 1px solid transparent; background: transparent; color: var(--text-muted, #949ba4);
                    font-size: 10px; font-weight: 700; padding: 3px 8px; border-radius: 6px; cursor: pointer; font-family: inherit;
                }
                .dash-tab:hover { color: var(--text-strong, #fff); background: rgba(255,255,255,0.06); }
                .dash-tab.active { color: #fff; background: rgba(88, 101, 242, 0.25); border-color: rgba(88, 101, 242, 0.5); }
                .claim-all-btn {
                    border: none; border-radius: 6px; padding: 4px 9px; font-size: 10px; font-weight: 800;
                    background: #248046; color: #fff; cursor: pointer; font-family: inherit; text-transform: uppercase; letter-spacing: 0.3px;
                }
                .claim-all-btn:hover:not(:disabled) { background: #1a6334; }
                .claim-all-btn:disabled { opacity: 0.5; cursor: not-allowed; }

                #orion-task-list { flex: 1 1 auto; min-height: 60px; overflow-y: auto; display: flex; flex-direction: column; gap: 8px; padding-right: 2px; }

                /* ── Task Cards ── */
                .task-card {
                    --state-color: #38bdf8;
                    --icon-bg-opacity: 16%;
                    --icon-color: var(--state-color);
                    display: flex; flex-direction: column; gap: 8px; padding: 10px 11px;
                    background: var(--control-secondary-background-default, #2b2d31);
                    border-radius: 8px; border: 1px solid var(--border-muted, rgba(255,255,255,0.07));
                    border-left: 4px solid var(--state-color);
                    box-shadow: 0 2px 6px rgba(0,0,0,0.18); transition: 0.25s; flex-shrink: 0;
                }
                .task-card.removing { animation: orionFadeOut 0.35s forwards; }
                .task-card.done { --state-color: #3BA55C; --icon-bg-opacity: 100%; --icon-color: #fff; }
                .task-card.failed { --state-color: #f04747; }
                .task-card.pending { --state-color: #faa61a; }

                .task-row { display: flex; gap: 10px; align-items: center; }
                .task-icon { position: relative; width: 36px; height: 36px; border-radius: 50%; flex: 0 0 auto; background-color: color-mix(in srgb, var(--state-color) var(--icon-bg-opacity), transparent); display: flex; align-items: center; justify-content: center; }
                .task-card.running .task-icon::before { content: ''; position: absolute; inset: 0; border-radius: 50%; z-index: 1; background: conic-gradient(#5865F2 0% var(--p, 0%), rgba(255,255,255,0.12) var(--p, 0%) 100%); -webkit-mask-image: radial-gradient(circle at center, transparent 14px, black 15px); mask-image: radial-gradient(circle at center, transparent 14px, black 15px); }
                .task-icon-inner { z-index: 2; color: var(--icon-color); display: flex; }

                .task-info { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
                .task-top-line { display: flex; align-items: center; gap: 6px; min-width: 0; }
                .task-name { font-size: 13px; font-weight: 700; color: var(--text-strong, #fff); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; flex: 1 1 auto; }
                .pct-badge { font-size: 11px; font-weight: 800; color: var(--state-color); flex-shrink: 0; }
                .task-badges { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
                .type-badge, .orb-badge, .status-badge {
                    font-size: 9px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.4px;
                    padding: 1px 6px; border-radius: 4px;
                }
                .status-badge { background: rgba(255,255,255,0.08); color: var(--state-color); }
                .type-badge { background: rgba(255,255,255,0.06); color: var(--text-muted, #949ba4); }
                .orb-badge { background: rgba(88, 101, 242, 0.18); color: #a5b4fc; }

                .task-bar-track { height: 5px; width: 100%; border-radius: 999px; background: rgba(255,255,255,0.08); overflow: hidden; }
                .task-bar-fill {
                    height: 100%; border-radius: 999px; background: var(--state-color);
                    transition: width 0.35s ease;
                }
                .task-card.running .task-bar-fill {
                    background: linear-gradient(90deg, #5865F2, #38bdf8, #5865F2);
                    background-size: 200% 100%; animation: orionShimmer 2.5s linear infinite;
                }

                .task-meta { font-size: 11px; font-weight: 600; color: var(--text-muted, #949ba4); display: flex; justify-content: space-between; align-items: center; gap: 8px; }
                .task-meta-left { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
                .task-meta-right { display: flex; align-items: center; gap: 6px; flex-shrink: 0; font-variant-numeric: tabular-nums; }
                .eta-text { color: #99aaf9; font-weight: 700; }

                .task-actions { flex: 0 0 auto; display: flex; align-items: center; gap: 4px; }
                .claim-btn, .goto-btn { padding: 5px 9px; border: none; border-radius: 6px; font-size: 10px; font-weight: 800; cursor: pointer; transition: 0.15s; text-transform: uppercase; letter-spacing: 0.3px; white-space: nowrap; font-family: inherit; color: #fff; }
                .claim-btn { background: #248046; }
                .claim-btn:hover:not(:disabled) { background: #1a6334; }
                .claim-btn:disabled { opacity: 0.5; cursor: not-allowed; }
                .claim-btn.failed { background: rgba(255,255,255,0.1); color: var(--text-default, #dbdee1); }
                .goto-btn { background: #5865F2; }
                .goto-btn:hover:not(:disabled) { background: #4752c4; }
                .mini-btn {
                    display: inline-flex; align-items: center; justify-content: center; gap: 3px;
                    padding: 4px 6px; border-radius: 6px; border: 1px solid rgba(255,255,255,0.08);
                    background: rgba(255,255,255,0.05); color: var(--text-muted, #949ba4);
                    font-size: 10px; font-weight: 700; cursor: pointer; font-family: inherit; transition: 0.15s;
                }
                .mini-btn:hover { color: #fff; background: rgba(255,255,255,0.12); }
                .mini-btn.skip:hover { color: #fff; background: rgba(240, 71, 71, 0.7); border-color: rgba(240, 71, 71, 0.8); }
                .mini-btn.retry:hover { color: #fff; background: rgba(88, 101, 242, 0.75); border-color: rgba(88, 101, 242, 0.9); }

                /* ── Picker ── */
                .picker-search-wrap {
                    position: relative; display: flex; align-items: center; flex-shrink: 0;
                    background: var(--background-base-lower, #111214); border: 1px solid var(--border-subtle, rgba(255,255,255,0.1));
                    border-radius: 8px; padding: 0 10px;
                }
                .picker-search-wrap svg { color: var(--text-muted, #949ba4); flex-shrink: 0; }
                #orion-search {
                    width: 100%; border: none; background: transparent; color: var(--text-strong, #fff);
                    font-size: 12px; padding: 8px; outline: none; font-family: inherit;
                }
                #orion-search::placeholder { color: var(--text-muted, #949ba4); }

                .picker-filters-row { display: flex; gap: 6px; flex-wrap: wrap; flex-shrink: 0; }
                .reward-filter, .type-filter { background-color: transparent; border: 1.5px solid; padding: 3px 9px; border-radius: 999px; font-size: 10px; font-weight: 700; cursor: pointer; transition: 0.15s; color: var(--text-subtle, #b5bac1); font-family: inherit; }
                .reward-filter:hover, .type-filter:hover { background-color: color-mix(in srgb, currentColor 20%, transparent); }
                .reward-filter.off, .type-filter.off { background: transparent; color: var(--text-muted, #949ba4); opacity: 0.38; }

                .picker-quest-list { display: flex; flex-direction: column; gap: 7px; flex: 1 1 auto; min-height: 70px; overflow-y: auto; padding-right: 3px; }
                .quest-pick { display: flex; gap: 10px; padding: 9px 10px; background: var(--control-secondary-background-default, #2b2d31); border-radius: 8px; border: 1px solid var(--border-muted, rgba(255,255,255,0.07)); border-left-width: 4px; cursor: pointer; transition: 0.15s; align-items: center; user-select: none; flex-shrink: 0; }
                .quest-pick:hover { filter: brightness(1.1); }
                .quest-pick.hidden { display: none !important; }

                .native-cb { appearance: none; width: 18px; height: 18px; margin: 0; flex-shrink: 0; border: 1.5px solid var(--checkbox-border-default, #80848e); border-radius: 4px; background: transparent; cursor: pointer; transition: 0.15s; display: grid; place-content: center; }
                .native-cb::before {
                    content: ''; width: 11px; height: 11px; opacity: 0; transition: 0.1s;
                    background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='white' stroke-width='3' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpolyline points='20 6 9 17 4 12'%3E%3C/polyline%3E%3C/svg%3E");
                    background-size: contain; background-repeat: no-repeat; background-position: center;
                }
                .native-cb:checked { background: #5865F2; border-color: #5865F2; }
                .native-cb:checked::before { opacity: 1; }

                .picker-section-title { font-size: 10px; font-weight: 800; color: var(--text-muted, #949ba4); text-transform: uppercase; letter-spacing: 0.5px; flex-shrink: 0; }
                .picker-options { display: flex; flex-direction: column; gap: 6px; flex-shrink: 0; }
                .orion-option { display: flex; justify-content: space-between; align-items: center; gap: 10px; background: var(--control-secondary-background-default, #2b2d31); padding: 8px 11px; border-radius: 8px; border: 1px solid var(--border-muted, rgba(255,255,255,0.07)); }
                .orion-option-label { font-size: 12px; font-weight: 600; color: var(--text-default, #dbdee1); }
                .opt-chips { display: flex; gap: 4px; flex-shrink: 0; }
                .opt-chip {
                    border: 1px solid rgba(255,255,255,0.12); background: rgba(255,255,255,0.04); color: var(--text-muted, #949ba4);
                    border-radius: 6px; padding: 3px 7px; font-size: 10px; font-weight: 700; cursor: pointer; font-family: inherit;
                }
                .opt-chip.selected { background: #5865F2; border-color: #5865F2; color: #fff; }

                .native-toggle { appearance: none; width: 38px; height: 20px; margin: 0; flex-shrink: 0; background: rgba(255,255,255,0.16); border-radius: 12px; cursor: pointer; position: relative; transition: 0.2s; border: 1px solid rgba(255,255,255,0.1); }
                .native-toggle::after { content: ''; position: absolute; top: 2px; left: 2px; width: 14px; height: 14px; background: white; border-radius: 50%; box-shadow: 0 1px 3px rgba(0,0,0,0.4); transition: 0.2s; }
                .native-toggle:checked { background: #5865F2; border-color: #5865F2; }
                .native-toggle:checked::after { transform: translateX(18px); }

                .orb-total { display: none; font-size: 11px; font-weight: 700; letter-spacing: 0.3px; color: #a5b4fc; text-align: center; flex-shrink: 0; }
                .picker-actions { display: flex; gap: 8px; flex-shrink: 0; }
                .quest-pick-btn { flex: 1; padding: 9px 12px; border: 1px solid transparent; border-radius: 8px; font-size: 12px; font-weight: 800; cursor: pointer; transition: 0.15s; display: flex; align-items: center; justify-content: center; gap: 6px; font-family: inherit; color: #fff; }
                .quest-pick-btn.start { background-color: #248046; }
                .quest-pick-btn.start:hover:not(:disabled) { background: #1a6334; }
                .quest-pick-btn.deselect { background-color: var(--control-secondary-background-default, #313338); border-color: rgba(255,255,255,0.1); color: var(--text-default, #dbdee1); }
                .quest-pick-btn.deselect:hover:not(:disabled) { filter: brightness(1.15); }
                .quest-pick-btn:disabled { opacity: 0.5; cursor: not-allowed; }

                .orion-notice {
                    display: flex; flex-direction: column; gap: 10px; padding: 16px; margin: auto 0;
                    background: var(--control-secondary-background-default, #2b2d31);
                    border: 1px solid var(--border-subtle, rgba(255,255,255,0.08));
                    border-left: 4px solid #5865F2; border-radius: 8px;
                }
                .orion-notice.success { border-left-color: #3BA55C; }
                .orion-notice.warn { border-left-color: #faa61a; }
                .orion-notice.err { border-left-color: #f04747; }
                .orion-notice-title { font-size: 13px; font-weight: 800; color: var(--text-strong, #fff); }
                .orion-notice-msg { font-size: 12px; line-height: 1.45; color: var(--text-default, #dbdee1); }
                .orion-notice-actions { display: flex; gap: 8px; margin-top: 4px; }
                .orion-user-pill { color: var(--text-muted, #949ba4); font-weight: 600; max-width: 170px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
            `;
            document.head.appendChild(style);

            this.root = document.createElement('div');
            this.root.id = 'orion-ui';
            this.root.innerHTML = `
                <div id="orion-head">
                    <div id="orion-title-wrap">
                        <div id="orion-title">${ICONS.BOLT} ${esc(CONFIG.NAME)}
                            <span style="opacity:0.6; font-size:10px; font-weight:600;">${esc(CONFIG.VERSION)}</span>
                            <span id="orion-mode-pill" class="mode-pill">ALL PARALLEL</span>
                        </div>
                        <div class="orion-subline">
                            <span>by <span class="dev-credit">${esc(CONFIG.OWNER)}</span></span>
                            <span id="orion-user-pill" class="orion-user-pill"></span>
                        </div>
                    </div>
                    <div id="orion-controls">
                        <span class="ctrl-btn active" id="orion-logs-btn" title="Toggle console logs">${ICONS.LOGS}</span>
                        <span class="ctrl-btn" id="orion-opts" title="Options">${ICONS.OPT}</span>
                        <span class="ctrl-btn" id="orion-close" title="Hide (Shift + .)">HIDE</span>
                        <span class="ctrl-btn ctrl-stop" id="orion-stop" title="Stop script">${ICONS.STOP} STOP</span>
                    </div>
                </div>
                <div id="orion-body"><div style="text-align:center; padding:30px; color:var(--text-muted,#949ba4); font-size:12px; font-weight:600;">Initializing System...</div></div>
                <div id="orion-options-drawer" style="display:none;"></div>
                <div id="orion-logs-wrap">
                    <div class="logs-bar">
                        <span>CONSOLE LOGS</span>
                        <button type="button" class="logs-clear" id="orion-clear-logs">CLEAR</button>
                    </div>
                    <div id="orion-logs"></div>
                </div>
            `;
            document.body.appendChild(this.root);
            this._syncHeaderMode();

            const head = document.getElementById('orion-head');

            head.addEventListener('dblclick', e => {
                if (e.target.closest('.ctrl-btn')) return;
                this.root.classList.toggle('collapsed');
            });

            head.addEventListener('mousedown', e => {
                if (e.target.closest('.ctrl-btn')) return;

                head.classList.add('dragging');

                const startX = e.clientX, startY = e.clientY;
                const rect = this.root.getBoundingClientRect();
                const initialLeft = rect.left, initialTop = rect.top;

                this.root.style.left = `${initialLeft}px`;
                this.root.style.top = `${initialTop}px`;
                this.root.style.right = 'auto';
                e.preventDefault();

                const onMouseMove = ev => {
                    this.root.style.left = `${Math.max(0, Math.min(initialLeft + (ev.clientX - startX), window.innerWidth - this.root.offsetWidth))}px`;
                    this.root.style.top = `${Math.max(0, Math.min(initialTop + (ev.clientY - startY), window.innerHeight - 50))}px`;
                };

                const onMouseUp = () => {
                    head.classList.remove('dragging');
                    document.removeEventListener('mousemove', onMouseMove);
                    document.removeEventListener('mouseup', onMouseUp);
                };

                document.addEventListener('mousemove', onMouseMove);
                document.addEventListener('mouseup', onMouseUp);
            });

            document.getElementById('orion-body').addEventListener('click', async (e) => {
                if (e.target.closest('.goto-btn')) {
                    if (Mods.Router) Mods.Router.transitionTo('/quest-home');
                    return;
                }

                if (e.target.closest('.rescan-btn')) {
                    if (Tasks._rescan) Tasks._rescan();
                    return;
                }

                if (e.target.closest('.close-ui-btn')) {
                    this.shutdown(true);
                    return;
                }

                const tabBtn = e.target.closest('.dash-tab');
                if (tabBtn) {
                    this.activeFilter = tabBtn.getAttribute('data-filter') || 'ALL';
                    this.render();
                    return;
                }

                const claimAllBtn = e.target.closest('#orion-claim-all');
                if (claimAllBtn && !claimAllBtn.disabled) {
                    claimAllBtn.disabled = true;
                    claimAllBtn.textContent = 'CLAIMING...';
                    const claimableIds = [...this.tasks.entries()]
                        .filter(([, t]) => t.claimable && t.claimState !== 'WAITING' && t.claimState !== 'FAILED')
                        .map(([id]) => id);
                    for (const id of claimableIds) {
                        if (!RUNTIME.running) break;
                        await this._claimSingle(id);
                        await sleep(350);
                    }
                    this._syncSummary();
                    return;
                }

                const skipBtn = e.target.closest('.skip-btn');
                if (skipBtn) {
                    const questId = skipBtn.getAttribute('data-id');
                    if (questId) Tasks.cancelTask(questId, true);
                    return;
                }

                const retryBtn = e.target.closest('.retry-btn');
                if (retryBtn) {
                    const questId = retryBtn.getAttribute('data-id');
                    if (questId) Tasks.retryTask(questId);
                    return;
                }

                const dismissBtn = e.target.closest('.dismiss-btn');
                if (dismissBtn) {
                    const questId = dismissBtn.getAttribute('data-id');
                    if (questId) this.removeTask(questId);
                    return;
                }

                const claimBtn = e.target.closest('.claim-btn');
                if (claimBtn && !claimBtn.disabled) {
                    const questId = claimBtn.getAttribute('data-id');
                    if (questId) await this._claimSingle(questId);
                }
            });

            const drawer = document.getElementById('orion-options-drawer');
            drawer.addEventListener('click', (e) => {
                if (e.target.closest('#orion-opts-back')) {
                    this.toggleOptions(false);
                    return;
                }
                const chip = e.target.closest('.opt-chip');
                if (chip) {
                    const key = chip.getAttribute('data-key');
                    const val = Number(chip.getAttribute('data-val'));
                    if (key && Number.isFinite(val)) {
                        RUNTIME[key] = val;
                        this._renderOptions();
                        this.log(`[System] Updated ${key} to ${val}.`, 'info');
                    }
                }
            });

            drawer.addEventListener('change', (e) => {
                const toggle = e.target.closest('.orion-opt-toggle');
                if (!toggle) return;
                const key = toggle.name;
                RUNTIME[key] = toggle.checked;
                if (key === 'runAll') this._syncHeaderMode();
                if (key === 'hideActivity') Patcher.syncPresenceSuppression();
                this.log(`[System] ${key} ${toggle.checked ? 'enabled' : 'disabled'}.`, 'info');
            });

            document.getElementById('orion-close').onclick = () => this.toggle();
            document.getElementById('orion-stop').onclick = () => this.shutdown();
            document.getElementById('orion-logs-btn').onclick = () => this.toggleLogs();
            document.getElementById('orion-opts').onclick = () => this.toggleOptions();
            document.getElementById('orion-clear-logs').onclick = () => {
                const box = document.getElementById('orion-logs');
                if (box) box.innerHTML = '';
            };

            this._hotkey = e => (e.key === '>' || (e.shiftKey && e.key === '.')) && this.toggle();
            document.addEventListener('keydown', this._hotkey);

            this.startTicker();
        },

        async _claimSingle(questId) {
            const taskData = this.tasks.get(questId);
            if (!taskData || !taskData.claimable) return;

            this.updateTask(questId, { ...taskData, claimState: 'WAITING' });
            try {
                const claimRes = await Tasks.claimReward(questId);
                if (claimRes?.body?.claimed_at) {
                    this.log(`[Claim] Reward for "${taskData.name}" claimed successfully!`, 'success');
                    this.updateTask(questId, { ...taskData, status: "CLAIMED", claimable: false, claimState: null });
                    setTimeout(() => this.removeTask(questId), 2000);
                } else {
                    this.log(`[Claim] Reward for "${taskData.name}" wasn't confirmed. Claim it from Discord's Quests page.`, 'warn');
                    this.updateTask(questId, { ...taskData, claimState: 'FAILED' });
                }
            } catch (err) {
                this.log(`[Claim] Action required for "${taskData.name}". Check Discord UI for captcha.`, 'warn');
                this.updateTask(questId, { ...taskData, claimState: 'FAILED' });
            }
        },

        _syncHeaderMode() {
            const pill = document.getElementById('orion-mode-pill');
            if (!pill) return;
            pill.textContent = RUNTIME.runAll ? 'ALL PARALLEL' : 'SAFE MODE';
            pill.classList.toggle('safe', !RUNTIME.runAll);
        },

        toggleLogs(force) {
            this.logsOpen = typeof force === 'boolean' ? force : !this.logsOpen;
            const wrap = document.getElementById('orion-logs-wrap');
            const btn = document.getElementById('orion-logs-btn');
            if (wrap) wrap.style.display = this.logsOpen ? 'flex' : 'none';
            if (btn) btn.classList.toggle('active', this.logsOpen);
        },

        toggleOptions(force) {
            this.optionsOpen = typeof force === 'boolean' ? force : !this.optionsOpen;
            const body = document.getElementById('orion-body');
            const drawer = document.getElementById('orion-options-drawer');
            const btn = document.getElementById('orion-opts');
            if (this.optionsOpen) {
                this._renderOptions();
                if (body) body.style.display = 'none';
                if (drawer) drawer.style.display = 'flex';
            } else {
                if (drawer) drawer.style.display = 'none';
                if (body) body.style.display = 'flex';
            }
            if (btn) btn.classList.toggle('active', this.optionsOpen);
        },

        _renderOptions() {
            const drawer = document.getElementById('orion-options-drawer');
            if (!drawer) return;

            const toggleRow = (name, label, checked) => `
                <div class="orion-option">
                    <span class="orion-option-label">${esc(label)}</span>
                    <input type="checkbox" name="${esc(name)}" class="native-toggle orion-opt-toggle" ${checked ? 'checked' : ''}>
                </div>`;

            const chipRow = (key, label, options, current) => `
                <div class="orion-option">
                    <span class="orion-option-label">${esc(label)}</span>
                    <div class="opt-chips">
                        ${options.map(([v, txt]) => `<button type="button" class="opt-chip ${Number(current) === v ? 'selected' : ''}" data-key="${esc(key)}" data-val="${v}">${esc(txt)}</button>`).join('')}
                    </div>
                </div>`;

            drawer.innerHTML = `
                <div class="opts-head">
                    <button type="button" id="orion-opts-back" class="opts-back-btn">${ICONS.BACK} Back</button>
                    <span class="opts-title">Engine Options</span>
                </div>
                <div class="picker-options">
                    ${toggleRow('runAll', 'Run all quests at the same time', RUNTIME.runAll)}
                    ${toggleRow('autoEnroll', 'Auto-enroll in quests', RUNTIME.autoEnroll)}
                    ${toggleRow('autoClaim', 'Auto-claim rewards', RUNTIME.autoClaim)}
                    ${toggleRow('hideActivity', 'Hide "Playing ..." activity status', RUNTIME.hideActivity)}
                    ${toggleRow('playSound', 'Sound on completion', RUNTIME.playSound)}
                    ${toggleRow('randomDelay', 'Random 1-30m delay between cycles', RUNTIME.randomDelay)}
                    ${chipRow('speedMultiplier', 'Video / Activity speed', [[1, '1x'], [1.5, '1.5x'], [1.75, '1.75x'], [2, '2x']], RUNTIME.speedMultiplier)}
                    ${chipRow('playSessionTailMin', 'Game linger tail', [[0, '0m'], [1, '1m'], [2, '2m']], RUNTIME.playSessionTailMin)}
                </div>`;
        },

        setUser(user) {
            const el = document.getElementById('orion-user-pill');
            if (!el) return;
            const tag = user?.username || user?.globalName || '';
            el.textContent = tag ? `· @${tag}` : '';
            el.title = user?.id ? `${tag} (${user.id})` : '';
        },

        showNotice({ title, message, tone = 'info', showGoToQuests = false, showRescan = false }) {
            const body = document.getElementById('orion-body');
            if (!body) return;
            body.innerHTML = `
                <div class="orion-notice ${esc(tone)}">
                    <div class="orion-notice-title">${esc(title)}</div>
                    <div class="orion-notice-msg">${esc(message)}</div>
                    <div class="orion-notice-actions">
                        ${showGoToQuests ? `<button type="button" class="quest-pick-btn start goto-btn" style="background:#5865F2;">GO TO QUESTS</button>` : ''}
                        ${showRescan ? `<button type="button" class="quest-pick-btn start rescan-btn">RESCAN</button>` : ''}
                        <button type="button" class="quest-pick-btn deselect close-ui-btn">CLOSE</button>
                    </div>
                </div>`;
        },

        toggle() {
            if (!this.root?.parentElement) return;  // dashboard already torn down
            this.root.style.display = this.root.style.display === 'none' ? 'flex' : 'none';
        },

        shutdown(immediate = false) {
            RUNTIME.running = false;
            if (!immediate) this.log("[System] Stopping script & cleaning up...", "warn");

            if (this.tickerId) { clearInterval(this.tickerId); this.tickerId = null; }
            if (this._hotkey) { document.removeEventListener('keydown', this._hotkey); this._hotkey = null; }

            for (const cleanupFn of RUNTIME.cleanups) {
                try { cleanupFn(); } catch (e) { this.log(`[Cleanup] ${e.message}`, 'debug'); }
            }
            RUNTIME.cleanups.clear();
            Traffic.clearOnStop();
            Patcher.clean();

            window.orionLock = false;
            if (window.__orionCtl) window.__orionCtl = null;

            const styles = document.getElementById('orion-styles');
            const root = this.root;
            if (immediate) {
                if (styles?.parentElement) styles.remove();
                if (root?.parentElement) root.remove();
            } else {
                setTimeout(() => {
                    if (styles?.parentElement) styles.remove();
                    if (root?.parentElement) root.remove();
                }, 800);
            }
        },

        _getPct(t) {
            if (t.done) return 100;
            if (t.pending || t.failed || !t.max) return 0;
            return Math.min(100, (t.cur / t.max) * 100);
        },

        _fmtDur(secs, type) {
            const n = Math.max(0, Math.round(Number(secs) || 0));
            if (type === 'ACHIEVEMENT') return `${n} goal${n === 1 ? '' : 's'}`;
            if (n < 60) return `${n}s`;
            const m = Math.floor(n / 60), s = n % 60;
            return s ? `${m}m ${s}s` : `${m}m`;
        },

        _fmtEta(t) {
            if (t.status !== 'RUNNING' || t.type === 'ACHIEVEMENT' || !t.max || t.cur >= t.max) return '';
            if (this.SERVER_DRIVEN.includes(t.type) && t.serverAt == null) return '';
            const rate = this.SERVER_DRIVEN.includes(t.type) ? 1 : Math.max(1, Number(RUNTIME.speedMultiplier) || 1.75);
            const remSec = Math.max(0, Math.ceil((t.max - t.cur) / rate));
            if (remSec <= 0) return '';
            const m = Math.floor(remSec / 60), s = remSec % 60;
            return m > 0 ? `~${m}m ${s}s` : `~${s}s`;
        },

        SERVER_DRIVEN: ["GAME", "STREAM"],

        startTicker() {
            if (this.tickerId) clearInterval(this.tickerId);
            this.tickerId = setInterval(() => {
                if (!RUNTIME.running) return clearInterval(this.tickerId);
                for (const [id, task] of this.tasks.entries()) {
                    if (task.status !== "RUNNING" || task.type === "ACHIEVEMENT") continue;

                    let cur;
                    if (this.SERVER_DRIVEN.includes(task.type)) {
                        if (task.serverAt == null) continue;  // no heartbeat yet, show nothing
                        cur = Math.min(task.serverCur + (Date.now() - task.serverAt) / 1000, task.max);
                    } else {
                        cur = Math.min(task.cur + (Number(RUNTIME.speedMultiplier) || 1.75), task.max);
                    }
                    this.updateTask(id, { cur });
                }
            }, 1000);
        },

        updateTask(id, data) {
            const oldData = this.tasks.get(id);
            const meta = this.questMeta.get(id);
            const isPending = data.status === "PENDING" || data.status === "QUEUE";
            const isDone = data.status === "COMPLETED" || data.status === "CLAIMED";
            const isFailed = data.status === "FAILED";

            const newData = {
                ...(meta || {}),
                ...oldData,
                ...data,
                done: isDone,
                pending: isPending,
                failed: isFailed
            };
            this.tasks.set(id, newData);

            if (oldData && oldData.status === newData.status && oldData.removing === newData.removing &&
                oldData.claimable === newData.claimable && oldData.claimState === newData.claimState &&
                oldData.actionRequired === newData.actionRequired && oldData.reason === newData.reason) {
                const card = document.getElementById(`orion-task-${esc(id)}`);
                if (card) {
                    const pct = this._getPct(newData);
                    const iconContainer = card.querySelector('.task-icon');
                    if (iconContainer) iconContainer.style.setProperty('--p', `${pct}%`);

                    const barFill = card.querySelector('.task-bar-fill');
                    if (barFill) barFill.style.width = `${pct.toFixed(1)}%`;

                    const pctBadge = card.querySelector('.pct-badge');
                    if (pctBadge) pctBadge.textContent = `${Math.floor(pct)}%`;

                    const progressText = card.querySelector('.progress-text');
                    if (progressText) {
                        const unit = newData.type === 'ACHIEVEMENT' ? '' : 's';
                        progressText.textContent = `${Math.min(Math.floor(newData.cur), newData.max)} / ${newData.max}${unit}`;
                    }

                    const etaEl = card.querySelector('.eta-text');
                    if (etaEl) etaEl.textContent = this._fmtEta(newData);

                    this._syncSummary();
                    return;
                }
            }
            this.render();
        },

        removeTask(id) {
            if (this.tasks.has(id)) {
                this.tasks.get(id).removing = true;
                this.render();
                setTimeout(() => {
                    this.tasks.delete(id);
                    if (RUNTIME.running && !window.__orionCtl?.idle && !document.querySelector('#orion-body .orion-notice')) {
                        this.render();
                    }
                }, 380);
            }
        },

        log(msg, type = 'info') {
            const colors = { info: "#5865F2", success: "#3BA55C", warn: "#faa61a", err: "#f04747", debug: "#999" };
            console.log(`%c[ORION] %c${msg}`, `color: ${CONFIG.THEME}; font-weight: bold;`, `color: ${colors[type] || colors.info}`);
            try {
                const box = document.getElementById('orion-logs');
                if (box && type !== 'debug') {
                    const el = document.createElement('div'); el.className = `log-item c-${type}`;
                    el.innerHTML = `<span class="log-ts">${new Date().toLocaleTimeString().split(' ')[0]}</span> <span>${esc(msg)}</span>`;
                    box.appendChild(el); box.scrollTop = box.scrollHeight;
                    while (box.children.length > CONFIG.MAX_LOG_ITEMS) box.firstChild.remove();
                }
            } catch (e) { console.debug('[Logger] DOM error:', e.message); }
        },

        _computeSummary() {
            let running = 0, queued = 0, done = 0, failed = 0, claimable = 0, pctSum = 0, pctCount = 0;
            for (const t of this.tasks.values()) {
                if (t.done) { done++; pctSum += 100; pctCount++; }
                else if (t.failed) failed++;
                else if (t.pending) { queued++; pctCount++; }
                else { running++; pctSum += this._getPct(t); pctCount++; }
                if (t.claimable && t.claimState !== 'WAITING' && t.claimState !== 'FAILED') claimable++;
            }
            const overallPct = pctCount > 0 ? Math.round(pctSum / pctCount) : 0;
            return { running, queued, done, failed, claimable, overallPct, total: this.tasks.size };
        },

        _syncSummary() {
            const summary = document.getElementById('orion-summary');
            if (!summary) return;
            const s = this._computeSummary();
            const pctEl = summary.querySelector('.summary-overall-pct');
            if (pctEl) pctEl.textContent = `${s.overallPct}% overall`;
            const fillEl = summary.querySelector('.summary-bar-fill');
            if (fillEl) fillEl.style.width = `${s.overallPct}%`;
            const pillsEl = summary.querySelector('.summary-pills');
            if (pillsEl) {
                pillsEl.innerHTML = `
                    ${s.running ? `<span class="stat-pill"><span class="stat-dot run"></span>${s.running} Running</span>` : ''}
                    ${s.queued ? `<span class="stat-pill"><span class="stat-dot queue"></span>${s.queued} Queued</span>` : ''}
                    ${s.done ? `<span class="stat-pill"><span class="stat-dot done"></span>${s.done} Done</span>` : ''}
                    ${s.failed ? `<span class="stat-pill"><span class="stat-dot fail"></span>${s.failed} Failed</span>` : ''}
                `;
            }
            const claimBtn = document.getElementById('orion-claim-all');
            if (claimBtn) {
                claimBtn.style.display = s.claimable >= 2 ? 'inline-flex' : 'none';
                if (!claimBtn.disabled) claimBtn.textContent = `CLAIM ALL (${s.claimable})`;
            }
        },

        render() {
            if (document.getElementById('orion-picker-form')) return;
            const body = document.getElementById('orion-body');
            if (!body) return;
            if (!this.tasks.size) {
                body.innerHTML = `<div style="text-align:center; padding:30px; color:var(--text-muted,#949ba4); font-size:12px; font-weight:600;">Waiting for tasks...</div>`;
                return;
            }

            const prevList = document.getElementById('orion-task-list');
            const prevScroll = prevList ? prevList.scrollTop : 0;

            const s = this._computeSummary();
            const sorted = [...this.tasks.entries()].sort((a, b) => {
                const ta = a[1], tb = b[1];
                if (ta.done !== tb.done) return ta.done ? 1 : -1;
                if (ta.failed !== tb.failed) return ta.failed ? 1 : -1;
                if (ta.pending !== tb.pending) return ta.pending ? 1 : -1;
                if (!ta.done && !ta.pending && !tb.done && !tb.pending) {
                    const pctA = ta.max ? ta.cur / ta.max : 0;
                    const pctB = tb.max ? tb.cur / tb.max : 0;
                    return pctB - pctA;
                }
                return 0;
            }).filter(([, t]) => {
                if (this.activeFilter === 'ACTIVE') return !t.done && !t.failed;
                if (this.activeFilter === 'DONE') return t.done || t.failed;
                return true;
            });

            const cardsHtml = sorted.length
                ? sorted.map(([id, t]) => {
                    const pct = this._getPct(t);
                    const pctStr = pct.toFixed(1);
                    const icon =
                        t.done ? ICONS.CHECK :
                        t.failed ? ICONS.STOP :
                        t.pending ? ICONS.CLOCK :
                        t.type === 'VIDEO' ? ICONS.VIDEO :
                        t.type === 'ACHIEVEMENT' ? ICONS.ACTIVITY :
                        t.type?.includes('GAME') ? ICONS.GAME :
                        t.type?.includes('STREAM') ? ICONS.STREAM :
                        ICONS.BOLT;

                    let statusText = t.status === 'CLAIMED' ? 'CLAIMED' : t.done ? 'COMPLETED' : t.status;
                    let progressLabel = t.pending ? (t.reason || 'In Queue') : t.failed ? (t.reason || 'Aborted') : 'Running';
                    const unit = t.type === 'ACHIEVEMENT' ? '' : 's';

                    let actionBtns = '';
                    if (t.claimable) {
                        if (t.claimState === 'WAITING') actionBtns = `<button type="button" class="claim-btn" disabled>WAITING...</button>`;
                        else if (t.claimState === 'FAILED') actionBtns = `<button type="button" class="claim-btn failed" disabled>OPEN QUESTS</button><button type="button" class="goto-btn">QUESTS</button>`;
                        else actionBtns = `<button type="button" class="claim-btn" data-id="${esc(id)}">CLAIM</button>`;
                    } else if (t.actionRequired === 'ENROLL') {
                        statusText = 'ENROLL NEEDED'; progressLabel = t.reason || 'Accept quest in Discord';
                        actionBtns = `<button type="button" class="goto-btn">GO TO QUESTS</button>`;
                    } else if (t.failed) {
                        actionBtns = `<button type="button" class="mini-btn retry retry-btn" data-id="${esc(id)}" title="Retry quest">${ICONS.RETRY} RETRY</button><button type="button" class="mini-btn dismiss-btn" data-id="${esc(id)}" title="Dismiss">${ICONS.CLOSE}</button>`;
                    } else if (!t.done) {
                        actionBtns = `<button type="button" class="mini-btn skip skip-btn" data-id="${esc(id)}" title="Skip this quest">${ICONS.CLOSE}</button>`;
                    }

                    const stateClass = t.done ? 'done' : t.failed ? 'failed' : t.pending ? 'pending' : 'running';
                    const removingClass = t.removing ? 'removing' : '';
                    const eta = this._fmtEta(t);

                    return `
                    <div id="orion-task-${esc(id)}" class="task-card ${stateClass} ${removingClass}">
                        <div class="task-row">
                            <div class="task-icon" style="--p: ${pctStr}%">
                                <div class="task-icon-inner">${icon}</div>
                            </div>
                            <div class="task-info">
                                <div class="task-top-line">
                                    <div class="task-name" title="${esc(t.name)}">${esc(t.name)}</div>
                                    <span class="pct-badge">${Math.floor(pct)}%</span>
                                </div>
                                <div class="task-badges">
                                    <span class="status-badge">${esc(statusText)}</span>
                                    <span class="type-badge">${esc(t.type || 'QUEST')}</span>
                                    ${t.orbText ? `<span class="orb-badge">${esc(t.orbText)}</span>` : ''}
                                </div>
                            </div>
                            ${actionBtns ? `<div class="task-actions">${actionBtns}</div>` : ''}
                        </div>
                        <div class="task-bar-track"><div class="task-bar-fill" style="width: ${pctStr}%"></div></div>
                        <div class="task-meta">
                            <span class="task-meta-left" title="${esc(progressLabel)}">${esc(progressLabel)}</span>
                            <span class="task-meta-right">
                                ${eta ? `<span class="eta-text">${esc(eta)}</span>` : ''}
                                <span class="progress-text">${Math.min(Math.floor(t.cur), t.max)} / ${t.max}${unit}</span>
                            </span>
                        </div>
                    </div>`;
                }).join('')
                : `<div style="text-align:center; padding:24px; color:var(--text-muted,#949ba4); font-size:12px;">No quests in this tab.</div>`;

            body.innerHTML = `
                <div id="orion-summary" class="orion-summary">
                    <div class="summary-top">
                        <div class="summary-pills">
                            ${s.running ? `<span class="stat-pill"><span class="stat-dot run"></span>${s.running} Running</span>` : ''}
                            ${s.queued ? `<span class="stat-pill"><span class="stat-dot queue"></span>${s.queued} Queued</span>` : ''}
                            ${s.done ? `<span class="stat-pill"><span class="stat-dot done"></span>${s.done} Done</span>` : ''}
                            ${s.failed ? `<span class="stat-pill"><span class="stat-dot fail"></span>${s.failed} Failed</span>` : ''}
                        </div>
                        <span class="summary-overall-pct">${s.overallPct}% overall</span>
                    </div>
                    <div class="summary-bar-track"><div class="summary-bar-fill" style="width: ${s.overallPct}%"></div></div>
                    <div class="summary-bottom">
                        <div class="dash-tabs">
                            <button type="button" class="dash-tab ${this.activeFilter === 'ALL' ? 'active' : ''}" data-filter="ALL">All (${s.total})</button>
                            <button type="button" class="dash-tab ${this.activeFilter === 'ACTIVE' ? 'active' : ''}" data-filter="ACTIVE">Active (${s.running + s.queued})</button>
                            <button type="button" class="dash-tab ${this.activeFilter === 'DONE' ? 'active' : ''}" data-filter="DONE">Done (${s.done + s.failed})</button>
                        </div>
                        <button type="button" id="orion-claim-all" class="claim-all-btn" style="display:${s.claimable >= 2 ? 'inline-flex' : 'none'};">CLAIM ALL (${s.claimable})</button>
                    </div>
                </div>
                <div id="orion-task-list">${cardsHtml}</div>
            `;

            const newList = document.getElementById('orion-task-list');
            if (newList) newList.scrollTop = prevScroll;
        },

        showQuestPicker(quests) {
            return new Promise((resolve) => {
                const body = document.getElementById('orion-body');
                const logsWrap = document.getElementById('orion-logs-wrap');
                const logsBtn = document.getElementById('orion-logs-btn');

                const closePicker = (data) => {
                    this.toggleOptions(false);
                    if (logsWrap) logsWrap.style.display = this.logsOpen ? 'flex' : 'none';
                    if (logsBtn) logsBtn.style.display = '';
                    if (body) { body.classList.remove('picker-mode'); body.innerHTML = ''; }
                    resolve(data);
                };

                if (!body) return closePicker({ selectedQuests: new Set(), autoEnroll: false, autoClaim: false, playSound: false, randomDelay: false });
                if (logsWrap) logsWrap.style.display = 'none';
                if (logsBtn) logsBtn.style.display = 'none';

                const items = [];
                const rewardTypes = new Map();
                const questTypes = new Set();
                const boosted = canUseMoreQuestOrbs();

                const REWARD_META = { 1: { label: "IN-GAME", color: "#e67e22" }, 3: { label: "AVATAR DECORATION", color: "#a358f2" }, 4: { label: "ORBS", color: "#5865F2" } };
                const REWARD_FALLBACK = { label: "OTHER", color: "#949ba4" };

                quests.forEach(q => {
                    const cfg = selectTaskConfig(q.config);
                    if (!cfg?.tasks) return;

                    const typeData = Tasks.detectType(cfg, q.config?.application?.id);
                    if (!typeData) return;
                    if (!SYS.IS_DESKTOP && (typeData.type === 'GAME' || typeData.type === 'STREAM')) return;

                    const rw = q.config?.rewardsConfig?.rewards?.[0];
                    const orbs = orbReward(q.config);
                    const rewardType = orbs ? 4 : (rw?.type ?? 0);
                    const rewardText = rw?.messages?.name ?? "Unknown Reward";
                    const meta = REWARD_META[rewardType] ?? REWARD_FALLBACK;

                    const displayType = typeData.type === 'WATCH_VIDEO' ? 'VIDEO' : typeData.type;
                    questTypes.add(displayType);

                    if (!rewardTypes.has(rewardType)) {
                        rewardTypes.set(rewardType, { label: meta.label, count: 0, type: rewardType, color: meta.color });
                    }
                    rewardTypes.get(rewardType).count++;

                    const orbText = fmtOrbs(orbs, boosted);
                    const orbVal = orbPayout(orbs, boosted);
                    const durText = this._fmtDur(typeData.target, displayType);

                    this.questMeta.set(q.id, { orbs: orbVal, orbText, durText });

                    items.push({
                        id: q.id,
                        name: q.config?.messages?.questName ?? "Unknown Quest",
                        type: displayType,
                        rewardType,
                        rewardText,
                        orbs: orbVal,
                        orbText,
                        durText,
                        color: meta.color
                    });
                });

                if (!items.length) return closePicker({ selectedQuests: new Set(), autoEnroll: false, autoClaim: false, playSound: false, randomDelay: false });

                const buildCard = (q) => `
                    <label class="quest-pick" data-rt="${q.rewardType}" data-qt="${esc(q.type)}" data-orbs="${q.orbs}" data-name="${esc((q.name + ' ' + (q.orbText || q.rewardText)).toLowerCase())}" style="border-left-color: ${q.color};">
                        <input type="checkbox" name="quests" value="${esc(q.id)}" class="native-cb" checked>
                        <div class="task-info">
                            <div class="task-name" title="${esc(q.name)}">${esc(q.name)}</div>
                            <div class="task-badges">
                                <span class="type-badge">${esc(q.type)}</span>
                                <span class="type-badge">${esc(q.durText)}</span>
                                <span class="orb-badge" style="color: ${q.color}; background: color-mix(in srgb, ${q.color} 15%, transparent);">${esc(q.orbText || q.rewardText)}</span>
                            </div>
                        </div>
                    </label>`;

                body.innerHTML = `
                    <form id="orion-picker-form">
                        <div class="picker-search-wrap">
                            ${ICONS.SEARCH}
                            <input type="text" id="orion-search" placeholder="Search ${items.length} quest(s)..." autocomplete="off">
                        </div>
                        ${(rewardTypes.size > 1 || questTypes.size > 1) ? `
                            <div class="picker-filters-row">
                                ${rewardTypes.size > 1 ? [...rewardTypes.values()].map(rt => `<button type="button" class="reward-filter" data-rt="${rt.type}" style="color: ${rt.color}; border-color: ${rt.color};">${rt.label} (${rt.count})</button>`).join('') : ''}
                                ${questTypes.size > 1 ? [...questTypes].map(t => `<button type="button" class="type-filter" data-qt="${esc(t)}">${esc(t)}</button>`).join('') : ''}
                            </div>
                        ` : ''}
                        <div id="orion-quest-list" class="picker-quest-list">${items.map(buildCard).join('')}
                            <div id="orion-no-quests" style="display: none; margin: auto; text-align: center; color: var(--text-muted,#949ba4); font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.5px;">
                                No matching quests
                            </div>
                        </div>

                        <div id="orion-orb-total" class="orb-total"></div>

                        <div class="picker-actions">
                            <button type="button" class="quest-pick-btn deselect" id="select-all-btn">DESELECT ALL</button>
                            <button type="submit" class="quest-pick-btn start" id="start-btn">${ICONS.BOLT} <span id="start-btn-text">RUN ALL (${items.length})</span></button>
                        </div>
                    </form>`;

                const form = document.getElementById('orion-picker-form');
                const selectAllBtn = document.getElementById('select-all-btn');
                const startBtn = document.getElementById('start-btn');
                const searchInput = document.getElementById('orion-search');

                const getVisibleCheckboxes = () => Array.from(form.querySelectorAll('.quest-pick input[type="checkbox"]'))
                    .filter(cb => !cb.closest('.quest-pick').classList.contains('hidden'));

                let balanceText = '';

                const syncUI = () => {
                    const visibleCbs = getVisibleCheckboxes();
                    const totalChecked = visibleCbs.filter(cb => cb.checked).length;

                    const orbTotal = document.getElementById('orion-orb-total');
                    if (orbTotal) {
                        const picked = visibleCbs.filter(cb => cb.checked).map(cb => cb.closest('.quest-pick'));
                        const orbs = picked.reduce((total, el) => total + (Number(el?.getAttribute('data-orbs')) || 0), 0);
                        const selectedText = orbs > 0 ? `${orbs} Orbs selected` : '';
                        const text = [selectedText, balanceText].filter(Boolean).join(' · ');
                        orbTotal.textContent = text;
                        orbTotal.style.display = text ? 'block' : 'none';
                    }

                    const startBtnText = document.getElementById('start-btn-text');
                    if (startBtnText) startBtnText.textContent = `${RUNTIME.runAll ? 'RUN ALL' : 'START'} (${totalChecked})`;
                    startBtn.disabled = totalChecked === 0;

                    if (visibleCbs.length === 0) {
                        selectAllBtn.disabled = true;
                        selectAllBtn.textContent = 'SELECT ALL';
                    } else {
                        selectAllBtn.disabled = false;
                        selectAllBtn.textContent = visibleCbs.every(cb => cb.checked) ? 'DESELECT ALL' : 'SELECT ALL';
                    }

                    const noQuestsMsg = document.getElementById('orion-no-quests');
                    if (noQuestsMsg) {
                        noQuestsMsg.style.display = visibleCbs.length === 0 ? 'block' : 'none';
                    }
                };

                form.addEventListener('change', (e) => { if (e.target.name === 'quests') syncUI(); });

                const activeRewards = new Set([...rewardTypes.keys()].map(String));
                const activeTypes = new Set([...questTypes]);
                let searchQuery = '';

                const applyFilters = () => {
                    form.querySelectorAll('.quest-pick').forEach(el => {
                        const rt = el.getAttribute('data-rt');
                        const qt = el.getAttribute('data-qt');
                        const text = el.getAttribute('data-name') || '';
                        const matchSearch = !searchQuery || text.includes(searchQuery);
                        el.classList.toggle('hidden', !(activeRewards.has(rt) && activeTypes.has(qt) && matchSearch));
                    });
                    syncUI();
                };

                searchInput.addEventListener('input', () => {
                    searchQuery = searchInput.value.trim().toLowerCase();
                    applyFilters();
                });

                const FILTER_KINDS = [
                    { cls: 'reward-filter', attr: 'data-rt', set: activeRewards },
                    { cls: 'type-filter', attr: 'data-qt', set: activeTypes }
                ];

                form.addEventListener('click', (e) => {
                    const kind = FILTER_KINDS.find(k => e.target.classList.contains(k.cls));
                    if (kind) {
                        e.preventDefault();
                        const value = e.target.getAttribute(kind.attr);
                        e.target.classList.toggle('off');
                        if (e.target.classList.contains('off')) kind.set.delete(value);
                        else kind.set.add(value);
                        applyFilters();
                        return;
                    }

                    if (e.target.id === 'select-all-btn') {
                        e.preventDefault();
                        const visibleCbs = getVisibleCheckboxes();
                        if (visibleCbs.length === 0) return;

                        const shouldCheck = !visibleCbs.every(cb => cb.checked);
                        visibleCbs.forEach(cb => { cb.checked = shouldCheck; });
                        syncUI();
                    }
                });

                form.addEventListener('submit', (e) => {
                    e.preventDefault();

                    const selected = getVisibleCheckboxes().filter(cb => cb.checked);
                    if (selected.length === 0) return;

                    closePicker({
                        selectedQuests: new Set(selected.map(cb => cb.value)),
                        autoEnroll: RUNTIME.autoEnroll,
                        autoClaim: RUNTIME.autoClaim,
                        playSound: RUNTIME.playSound,
                        randomDelay: RUNTIME.randomDelay
                    });
                });

                body.classList.add('picker-mode');
                syncUI();

                readOrbBalance()
                    .then(balance => {
                        if (balance === null) {
                            Logger.log('[System] Discord sent no Orb balance, so the picker shows none.', 'warn');
                            return;
                        }
                        balanceText = `${balance} Orbs on the account`;
                        syncUI();
                    })
                    .catch(e => Logger.log(`[System] Could not read the Orb balance: ${e?.message ?? e}`, 'warn'));
            });
        }
    };

    /* ── request queue ────────────────────────────────────────────
       Supports concurrent workers when running all quests simultaneously,
       respects global and per-route 429 rate limits with backoff.
    ── ── ── ── ── ── ── ── ── ── ── ── ── ── ── ── ── ── ── ── */

    const Traffic = {
        queue: [],
        enrollQueue: [],
        activeWorkers: 0,
        MAX_WORKERS: 4,
        globalPausedUntil: 0,
        _draining: false,
        _drainingEnroll: false,
        _epoch: 0,
        _retryTimers: new Set(),

        async enqueue(url, body, onStatus) {
            if (!RUNTIME.running) return Promise.reject(new Error("Stopped"));
            return new Promise((resolve, reject) => {
                const req = { url, body, resolve, reject, attempts: 0, onStatus };
                if (url.endsWith('/enroll')) {
                    this.enrollQueue.push(req);
                    this.processEnroll();
                } else {
                    this.queue.push(req);
                    this.process();
                }
            });
        },

        clearOnStop() {
            this._epoch++;
            for (const tid of this._retryTimers) clearTimeout(tid);
            this._retryTimers.clear();
            while (this.queue.length > 0) this.queue.shift().reject(new Error("Shutdown"));
            while (this.enrollQueue.length > 0) this.enrollQueue.shift().reject(new Error("Shutdown"));
            this.globalPausedUntil = 0;
            this.activeWorkers = 0;
            this._draining = false;
            this._drainingEnroll = false;
        },

        async processEnroll() {
            if (this._drainingEnroll) return;
            this._drainingEnroll = true;
            const ep = this._epoch;
            try {
                while (this.enrollQueue.length > 0 && this._epoch === ep) {
                    if (!RUNTIME.running) {
                        this.clearOnStop();
                        return;
                    }
                    const now = Date.now();
                    if (this.globalPausedUntil > now) {
                        await sleep(Math.min(this.globalPausedUntil - now, 120000));
                        continue;
                    }
                    const req = this.enrollQueue.shift();
                    if (!req) break;
                    req.onStatus?.('Enrolling...');
                    await this._dispatch(req, true, ep);
                    if (RUNTIME.running && this._epoch === ep && this.enrollQueue.length > 0) {
                        await sleep(rnd(650, 1100));
                    }
                }
            } finally {
                if (this._epoch === ep) this._drainingEnroll = false;
            }
        },

        async process() {
            if (this._draining) return;
            this._draining = true;
            const ep = this._epoch;
            try {
                const limit = RUNTIME.runAll ? this.MAX_WORKERS : 1;
                while (this.queue.length > 0 && this.activeWorkers < limit && this._epoch === ep) {
                    if (!RUNTIME.running) {
                        this.clearOnStop();
                        return;
                    }
                    const now = Date.now();
                    if (this.globalPausedUntil > now) {
                        await sleep(Math.min(this.globalPausedUntil - now, 120000));
                        continue;
                    }
                    const req = this.queue.shift();
                    if (!req) break;
                    this.activeWorkers++;
                    this._dispatch(req, false, ep).finally(() => {
                        if (this._epoch === ep) this.activeWorkers = Math.max(0, this.activeWorkers - 1);
                        if (RUNTIME.running && this._epoch === ep && this.queue.length > 0) this.process();
                    });
                    if (this.queue.length > 0) {
                        await sleep(RUNTIME.runAll ? rnd(180, 350) : rnd(1200, 1800));
                    }
                }
            } finally {
                if (this._epoch === ep) this._draining = false;
            }
        },

        async _dispatch(req, isEnroll = false, ep = this._epoch) {
            if (!RUNTIME.running || this._epoch !== ep) {
                req.reject(new Error("Shutdown"));
                return;
            }
            let timeoutId;
            try {
                const res = await Promise.race([
                    Mods.API.post({ url: req.url, body: req.body }),
                    new Promise((_, reject) => {
                        timeoutId = setTimeout(() => {
                            const err = new Error('Request timed out (30s)');
                            err.status = 408;
                            reject(err);
                        }, 30000);
                    })
                ]);
                clearTimeout(timeoutId);
                req.resolve(res);
            } catch (e) {
                clearTimeout(timeoutId);
                if (!RUNTIME.running || this._epoch !== ep) {
                    req.reject(new Error("Shutdown"));
                    return;
                }
                const err = ErrorHandler.classify(e);

                if (err.isRetryable && req.attempts < SYS.MAX_RETRIES) {
                    req.attempts++;
                    const rawRetry = Number(e?.body?.retry_after);
                    const baseDelay = Number.isFinite(rawRetry) && rawRetry > 0
                        ? Math.min(rawRetry * 1000, 120000)
                        : Math.pow(2, req.attempts) * 1000;
                    const isGlobal = e?.body?.global === true;
                    const retryJitter = rnd(250, 800);
                    const waitMs = baseDelay + retryJitter;
                    const waitSec = Math.max(1, Math.ceil(waitMs / 1000));

                    Logger.log(`[Network] Retry ${req.attempts}/${SYS.MAX_RETRIES} in ${waitSec}s (HTTP ${err.status})`, 'warn');
                    req.onStatus?.(`HTTP ${err.status} — retrying in ${waitSec}s (${req.attempts}/${SYS.MAX_RETRIES})`);

                    if (isGlobal) {
                        this.globalPausedUntil = Math.max(this.globalPausedUntil, Date.now() + waitMs);
                        if (isEnroll) {
                            this.enrollQueue.unshift(req);
                            this.processEnroll();
                        } else {
                            this.queue.unshift(req);
                            this.process();
                        }
                    } else {
                        const tid = setTimeout(() => {
                            this._retryTimers.delete(tid);
                            if (!RUNTIME.running || this._epoch !== ep) {
                                req.reject(new Error('Shutdown'));
                                return;
                            }
                            if (isEnroll) {
                                this.enrollQueue.push(req);
                                this.processEnroll();
                            } else {
                                this.queue.push(req);
                                this.process();
                            }
                        }, waitMs);
                        this._retryTimers.add(tid);
                    }
                } else if (err.isClientError) {
                    Logger.log(`[Network] HTTP ${err.status}: ${req.url}`, 'debug');
                    req.reject(e);
                } else {
                    Logger.log(`[Network] Request to ${req.url} failed: ${err.message}`, 'err');
                    req.reject(e);
                }
            }
        }
    };

    /* ── store patching ───────────────────────────────────────────
       Monkey-patches Discord's RunStore/StreamStore so the client
       believes a game process is running. Fake PIDs, exePaths, and
       RPC payloads are injected and cleaned up on task completion.
    ── ── ── ── ── ── ── ── ── ── ── ── ── ── ── ── ── ── ── ── */

    let Mods = {};  // populated by loadModules(), holds Discord webpack internals

    /* HIDE_ACTIVITY note: skipping our own LOCAL_ACTIVITY_UPDATE dispatch is not enough
       to hide the status. Discord builds the "Playing X" presence from the store itself:
       LocalActivityStore/ActivityTrackingStore read getVisibleRunningGames()/getVisibleGame(),
       which we patch below for quest eligibility (issue #43). So the only way to stay
       invisible while keeping the spoof is to turn Discord's own status.showCurrentGame off
       for the duration and restore it on cleanup. Same setting Vencord's
       GameActivityToggle drives. */

    const Patcher = {
        games: [], real: {}, active: false,
        savedShowCurrentGame: null,  // value before we forced it off; null = not suppressed
        _unhide: null,               // pagehide listener, detached once the setting is restored

        // Overriding getRunningGames alone is no longer enough. Canary derives quest
        // eligibility from the "visible"/"candidate" views, and a game absent from those
        // never gets a heartbeat scheduled, so the quest sits at 0% forever (issue #43).
        // Older builds don't expose all of these, so each is patched only if present.
        PATCHED: ['getRunningGames', 'getGameForPID', 'getVisibleGame', 'getVisibleRunningGames',
                  'getRunningDiscordApplicationIds', 'getCandidateGames'],

        // stash originals so we can restore them on cleanup
        init(Store) {
            if (!Store) return;
            this.real = {};
            for (const name of this.PATCHED) {
                if (typeof Store[name] === 'function') this.real[name] = Store[name];
            }
            const absent = this.PATCHED.filter(n => !this.real[n]);
            if (absent.length) Logger.log(`[Patcher] Store lacks ${absent.join(', ')}, not patching those.`, 'debug');
        },

        // swap between real and patched store methods
        toggle(on) {
            const S = Mods.RunStore;
            const real = this.real;

            if (on && !this.active) {
                S.getRunningGames = () => [...real.getRunningGames.call(S), ...this.games];
                S.getGameForPID = (pid) => this.games.find(g => g.pid === pid) || real.getGameForPID.call(S, pid);

                // our game wins as "the" visible one, which is the whole point of the spoof
                if (real.getVisibleGame) S.getVisibleGame = () => this.games[0] ?? real.getVisibleGame.call(S);
                if (real.getVisibleRunningGames) S.getVisibleRunningGames = () => [...real.getVisibleRunningGames.call(S), ...this.games];
                if (real.getCandidateGames) S.getCandidateGames = () => [...real.getCandidateGames.call(S), ...this.games];
                if (real.getRunningDiscordApplicationIds) {
                    S.getRunningDiscordApplicationIds = () => {
                        const ids = real.getRunningDiscordApplicationIds.call(S);
                        const ours = this.games.map(g => String(g.id));
                        // shape varies by build, so preserve whichever collection came back
                        return ids instanceof Set ? new Set([...ids, ...ours]) : [...(ids ?? []), ...ours];
                    };
                }
                this.active = true;
            } else if (!on && this.active) {
                for (const [name, fn] of Object.entries(real)) S[name] = fn;
                this.active = false;
            }
        },

        // Force showCurrentGame off while a fake game is up and hideActivity is on,
        // restore it once the last one goes away.
        syncPresenceSuppression() {
            const setting = Mods.ShowCurrentGame;
            const shouldSuppress = RUNTIME.hideActivity && this.games.length > 0;

            if (!setting) {
                if (shouldSuppress) Logger.log('[Patcher] status.showCurrentGame not found, cannot hide activity.', 'warn');
                return;
            }

            if (shouldSuppress && this.savedShowCurrentGame === null) {
                try {
                    // undefined = couldn't read it; assume it was on (Discord's default) so
                    // cleanup restores rather than silently leaving the user's status off
                    this.savedShowCurrentGame = setting.getSetting() !== false;
                    if (this.savedShowCurrentGame) {
                        Promise.resolve(setting.updateSetting(false)).catch(e =>
                            Logger.log(`[Patcher] Could not turn showCurrentGame off, activity stays visible: ${e.message}`, 'warn'));
                        // Reload skips shutdown entirely, and reloading is the first thing most
                        // people try when something looks stuck. Attempt the restore on the way
                        // out, and say plainly what to do if it doesn't land, because the write
                        // is async and a page teardown gives it no guarantee of completing.
                        this._unhide = () => { try { setting.updateSetting(true); } catch (_) { } };
                        window.addEventListener('pagehide', this._unhide);
                        Logger.log('[Patcher] Your "Display current activity as a status message" setting is off while quests run. STOP puts it back. If Discord is closed or reloaded before then, re-enable it in Discord settings.', 'warn');
                    }
                } catch (e) {
                    this.savedShowCurrentGame = null;
                    Logger.log(`[Patcher] showCurrentGame read failed, cannot hide activity: ${e.message}`, 'warn');
                }
            } else if (!shouldSuppress && this.savedShowCurrentGame !== null) {
                const restore = this.savedShowCurrentGame;
                this.savedShowCurrentGame = null;
                if (this._unhide) { window.removeEventListener('pagehide', this._unhide); this._unhide = null; }
                if (restore) {
                    try {
                        Promise.resolve(setting.updateSetting(true)).catch(e =>
                            Logger.log(`[Patcher] Failed to restore showCurrentGame. Re-enable "Display current activity as a status message" in Discord settings: ${e.message}`, 'err'));
                    } catch (e) {
                        Logger.log(`[Patcher] Failed to restore showCurrentGame. Re-enable "Display current activity as a status message" in Discord settings: ${e.message}`, 'err');
                    }
                }
            }
        },

        add(g) {
            if (this.games.some(x => x.pid === g.pid)) return;
            this.games.push(g);
            this.toggle(true);
            this.syncPresenceSuppression();
            this.dispatch([g], []);
            this.rpc(g);
        },

        remove(g) {
            const before = this.games.length;
            this.games = this.games.filter(x => x.pid !== g.pid);
            if (this.games.length === before) return;

            this.dispatch([], [g]);
            this.syncPresenceSuppression();
            if (!this.games.length) {
                this.toggle(false);
                this.rpc(null);
            } else {
                this.rpc(this.games[0]);
            }
        },

        // callers pass arrays; don't re-wrap (a re-wrap turned [] into [[]] and emitted
        // malformed added/removed shapes to any Flux consumer). Matches the Vencord port.
        dispatch(added, removed) {
            Mods.Dispatcher?.dispatch({
                type: CONST.EVT.GAME,
                added,
                removed,
                games: Mods.RunStore.getRunningGames()
            });
        },

        rpc(g) {
            if (RUNTIME.hideActivity && g) return;
            try {
                Mods.Dispatcher?.dispatch({
                    type: CONST.EVT.RPC,
                    socketId: null,
                    // use a fake PID (9999) and null activity to clear the playing status
                    pid: g ? g.pid : 9999,
                    activity: g ? {
                        application_id: g.id,
                        name: g.name,
                        type: 0,
                        details: null,
                        state: null,
                        timestamps: { start: g.start },
                        icon: g.icon,
                        assets: null
                    } : null
                });
            } catch (e) {
                Logger.log(`[RPC Cleanup] ${e.message}`, 'debug');
            }
        },

        clean() {
            this.games = [];
            this.toggle(false);
            // games emptied first, so this always restores showCurrentGame
            this.syncPresenceSuppression();
            this.rpc(null);
        }
    };

    // Pull something a user can act on out of a QUESTS_SEND_HEARTBEAT_FAILURE payload. Discord
    // wraps the failure in its own error type, so the useful parts sit at different depths
    // depending on whether the request got a response at all.
    const describeHeartbeatError = payload => {
        const e = payload?.error ?? payload;
        const parts = [];
        const status = e?.status ?? e?.httpStatus;
        if (status) parts.push(`HTTP ${status}`);
        const code = e?.body?.code ?? e?.code;
        if (code != null && code !== status) parts.push(`code ${code}`);
        const message = e?.body?.message ?? e?.message;
        if (message) parts.push(String(message));
        if (!parts.length) {
            try { parts.push(JSON.stringify(e).slice(0, 160)); } catch { parts.push(String(e)); }
        }
        return parts.join(', ') || 'no detail';
    };

    /* ── task handlers ────────────────────────────────────────────
       Each quest type (VIDEO, GAME, STREAM, ACTIVITY) has its own
       handler. GAME/STREAM share a generic() path that patches stores
       and listens for heartbeat events. VIDEO and ACTIVITY poll in a
       loop instead. Failed quest IDs go into `skipped` so we don't
       re-attempt them on the next cycle.
    ── ── ── ── ── ── ── ── ── ── ── ── ── ── ── ── ── ── ── ── */

    const Tasks = {
        skipped: new Set(),  // quest IDs that returned 4xx or were skipped, no point retrying
        outcomes: new Map(),
        _streamReal: undefined,         // untouched StreamStore method, captured before the first spoof
        _streamSpoofs: new Map(),       // active STREAM tasks holding the spoof
        _taskStops: new Map(),          // questId -> per-task abort callback
        _stoppedByUser: new Set(),      // quests cancelled individually during this run
        _wakeOnRetry: null,             // wakes main loop if sitting in post-run wait
        _rescan: null,                  // restarts quest scan from UI notice

        resetState() {
            this.skipped.clear();
            this.outcomes.clear();
            this._stoppedByUser.clear();
            this._taskStops.clear();
            this._wakeOnRetry = null;
            Logger.tasks.clear();
            Logger.questMeta.clear();
        },

        registerStop(questId, fn) {
            this._taskStops.set(questId, fn);
        },

        clearStop(questId, fn) {
            if (!fn || this._taskStops.get(questId) === fn) this._taskStops.delete(questId);
        },

        isStopped(questId) {
            return !RUNTIME.running || this._stoppedByUser.has(questId);
        },

        cancelTask(questId, userInitiated = false) {
            if (userInitiated) {
                this._stoppedByUser.add(questId);
                this.skipped.add(questId);
                recordOutcome(this.outcomes, questId, 'blocked');
                const meta = Logger.tasks.get(questId);
                Logger.log(`[Task] Skipped "${meta?.name ?? questId}" by user.`, 'warn');
            }
            const stopFn = this._taskStops.get(questId);
            this._taskStops.delete(questId);
            if (stopFn) {
                try { stopFn(); } catch (e) { Logger.log(`[Task] Stop error: ${e?.message}`, 'debug'); }
            }
            if (userInitiated) Logger.removeTask(questId);
        },

        retryTask(questId) {
            this._stoppedByUser.delete(questId);
            this.skipped.delete(questId);
            this.outcomes.delete(questId);
            const cur = Logger.tasks.get(questId);
            if (cur) {
                Logger.updateTask(questId, {
                    name: cur.name, type: cur.type, cur: 0, max: cur.max,
                    status: "QUEUE", reason: null, claimable: false, claimState: null
                });
                Logger.log(`[Task] Re-queued "${cur.name}" for retry.`, 'info');
            }
            if (this._wakeOnRetry) {
                const wake = this._wakeOnRetry;
                this._wakeOnRetry = null;
                wake();
            }
        },

        _syncStreamSpoof() {
            if (!Mods.StreamStore) return;
            let latest;
            for (const v of this._streamSpoofs.values()) latest = v;
            if (!latest) {
                Mods.StreamStore.getStreamerActiveStreamMetadata = this._streamReal;
                return;
            }
            const current = latest;
            Mods.StreamStore.getStreamerActiveStreamMetadata = () => ({
                id: current.id, pid: current.pid, sourceName: current.sourceName
            });
        },

        // userStatus.progress is a plain object over REST, but dispatched payloads go through
        // the client's own transform first, so the shape isn't ours to assume. Defensive: if
        // it ever arrives as a Map, indexing with [] would read undefined and silently look
        // like "no progress".
        readProgress(userStatus, key) {
            const p = userStatus?.progress;
            const entry = p instanceof Map ? p.get(key) : p?.[key];
            return entry?.value ?? userStatus?.streamProgressSeconds ?? 0;
        },

        sanitize(name) { return name.replace(/[^a-zA-Z0-9 ]/g, "").trim().replace(/\s+/g, " "); },

        // Newer quest configs (taskConfigV2) carry the app per task as
        // tasks[key].applications[]; older ones had a single config.application.id.
        // A GAME quest built with the wrong id produces a fake process Discord can't
        // match to the quest, so it never schedules a heartbeat (issue #43).
        appIdFor(cfg, keyName, legacyAppId) {
            return taskAt(cfg?.tasks, keyName)?.applications?.[0]?.id ?? legacyAppId ?? null;
        },

        // Match task keys from the quest config to our handler types.
        //
        // The exact keys come first and the loose prefixes last, and that order is the whole
        // point. This used to test `k.includes("PLAY")` before anything else, and
        // "PLAY_ACTIVITY".includes("PLAY") is true, so every activity quest was routed to the
        // GAME handler: it injected a fake process and then waited for heartbeats Discord does
        // not send for an activity task, so the quest never finished and the ACTIVITY handler
        // was unreachable for its own quest type. Verified against a live client.
        //
        // The prefix entries still catch platform variants (PLAY_ON_XBOX, WATCH_VIDEO_ON_MOBILE)
        // and anything new Discord adds under the same families.
        /*
         * Task keys this client can actually drive. Most quests offer several: 38 of the 66 on a live
         * account carry two or three, always a desktop key beside console or mobile variants. Matching
         * by prefix and taking whichever the server happened to list first works only while the server
         * keeps listing the desktop one first. If that order ever changes, Orion picks PLAY_ON_XBOX,
         * injects a desktop process for it, reads progress under a key Discord never credits, and looks
         * healthy for 25 minutes before timing out. Prefer the exact key, and refuse the console-only
         * quests outright instead of pretending to run them.
         */
        detectType(cfg, applicationId) {
            const keys = taskKeys(cfg.tasks);
            // STREAM sits last of the desktop families on purpose. Discord will not open a
            // heartbeat for STREAM_ON_DESKTOP unless you are really Going Live with someone else
            // in the channel, and the engine only fakes the third of those checks, so that task
            // can only time out. A quest carrying STREAM_ON_DESKTOP beside PLAY_ON_DESKTOP or
            // WATCH_VIDEO used to be routed to the one path that cannot finish. See issue #75.
            const typeMap = [
                { match: k => k === "ACHIEVEMENT_IN_ACTIVITY", type: "ACHIEVEMENT" },
                { match: k => k === "PLAY_ACTIVITY", type: "ACTIVITY" },
                { match: k => k.includes("VIDEO"), type: "WATCH_VIDEO", prefer: ["WATCH_VIDEO"] },
                { match: k => k.startsWith("PLAY"), type: "GAME", prefer: ["PLAY_ON_DESKTOP"] },
                { match: k => k.startsWith("STREAM"), type: "STREAM", prefer: ["STREAM_ON_DESKTOP"] },
                { match: k => k.includes("ACTIVITY"), type: "ACTIVITY" }
            ];

            for (const { match, type, prefer } of typeMap) {
                const keyName = (prefer && keys.find(k => prefer.includes(k)))
                    || keys.find(k => match(k) && !CONSOLE_ONLY_KEYS.has(k));
                if (keyName) {
                    return {
                        type, keyName,
                        target: taskAt(cfg.tasks, keyName)?.target ?? 0,
                        appId: this.appIdFor(cfg, keyName, applicationId)
                    };
                }
            }

            // Every key was a console one, so there is nothing this client can do with the quest.
            if (keys.length > 0 && keys.every(k => CONSOLE_ONLY_KEYS.has(k))) return null;

            if (applicationId) {
                return {
                    type: "GAME", keyName: "PLAY_ON_DESKTOP",
                    target: taskAt(cfg.tasks, keys[0])?.target ?? 0,
                    appId: applicationId
                };
            }

            return null;
        },

        // Which win32 executable to claim, and where to say it lives.
        //
        // Discord's executables[] entries are not always a bare file name, and the array does not
        // come back in a stable order. Live on 2026-09-21: Dragonheir's entries include
        // "dragonheir silent gods/dragonheir.exe", and Marvel Rivals came back as
        // [test, shipping, marvel, launcher] and then as [test, launcher, marvel, shipping]
        // minutes apart. Taking the first win32 entry and pasting it after "C:\Program Files\
        // <Game>\" doubled the game folder, left a slash inside the reported executable name,
        // which no real process report contains, and named a different binary run to run.
        // relPath is relative to Program Files and always uses forward slashes.
        pickExecutable(executables, cleanName) {
            const loose = v => v.replace(/[^a-z0-9]/gi, "").toLowerCase();
            const fallbackExe = `${cleanName.replace(/\s+/g, "")}.exe`;

            const win32 = (Array.isArray(executables) ? executables : [])
                .filter(x => x?.os === "win32" && typeof x.name === "string" && x.name.length > 0)
                .map(x => x.name.replace(">", "").replace(/\\/g, "/"));
            if (win32.length === 0) return { exeName: fallbackExe, relPath: `${cleanName}/${fallbackExe}` };

            const rank = n => [
                /(^|[-_./ ])test([-_. ]|\.exe$)/i.test(n) ? "1" : "0",   // an internal build
                /launcher/i.test(n) ? "1" : "0",                          // the launcher, not the game
                n.includes("/") ? "1" : "0",                              // needs a directory guessed
                n
            ].join("");
            const chosen = win32.slice().sort((a, b) => (rank(a) < rank(b) ? -1 : rank(a) > rank(b) ? 1 : 0))[0];
            const parts = chosen.split("/").filter(Boolean);
            const exeName = parts[parts.length - 1];
            const dirs = parts.slice(0, -1);

            // Discord sometimes spells the game folder into the entry itself; prepending our own
            // copy on top is what produced ".../dragonheir silent gods/dragonheir silent gods/".
            const alreadyRooted = dirs.length > 0 && loose(dirs[0]) === loose(cleanName);
            return { exeName, relPath: (alreadyRooted ? parts : [cleanName, ...parts]).join("/") };
        },

        // pull real exe metadata from Discord's app registry; falls back to synthetic paths
        async fetchGameData(appId, appName) {
            try {
                const res = await Mods.API.get({ url: `/applications/public?application_ids=${appId}` });
                const appData = res?.body?.[0];
                const cleanName = this.sanitize(appData?.name || appName);
                const { exeName, relPath } = this.pickExecutable(appData?.executables, cleanName);

                return {
                    name: appData?.name || appName,
                    icon: appData?.icon,
                    exeName,
                    cmdLine: `C:\\Program Files\\${relPath.replace(/\//g, "\\")}`,
                    exePath: `c:/program files/${relPath.toLowerCase()}`,
                    id: appId
                };
            } catch (e) {
                Logger.log(`[FetchGame] Fallback for ${appName}: ${e?.message ?? e}`, 'debug');
                const cleanName = this.sanitize(appName);
                const safeExe = `${cleanName.replace(/\s+/g, "")}.exe`;
                return {
                    name: appName, exeName: safeExe,
                    cmdLine: `C:\\Program Files\\${cleanName}\\${safeExe}`,
                    exePath: `c:/program files/${cleanName.toLowerCase()}/${safeExe}`,
                    id: appId
                };
            }
        },

        async claimReward(questId) {
            return await Mods.API.post({
                url: `/quests/${questId}/claim-reward`,
                // Shaped after Discord's own claim action, which sends platform, location,
                // is_targeted and the two sealed fields, and nothing else. Orion used to add
                // metadata_raw and traffic_metadata_raw, which Discord never sends, while
                // nulling the sealed value that is sitting on the quest record.
                body: { platform: 0, location: 11, is_targeted: false, metadata_sealed: null, traffic_metadata_sealed: sealedFor(questId) }
            });
        },

        // safely aborts a broken or timed-out task, marks it as FAILED in the UI,
        // and adds it to the skip list to prevent infinite retry loops
        failTask(q, t, reason) {
            if (this._stoppedByUser.has(q.id)) return;
            const currentProgress = Logger.tasks.get(q.id)?.cur ?? 0;
            Logger.updateTask(q.id, { name: t.name, type: t.type, cur: currentProgress, max: t.target, status: "FAILED", reason });
            Logger.log(`[Task] Aborted "${t.name}": ${reason}`, 'err');
            Tasks.skipped.add(q.id);
            recordOutcome(Tasks.outcomes, q.id, 'failed');
        },

        // sends fake video-progress timestamps until Discord marks the quest done
        async VIDEO(q, t, s) {
            let cur = s?.progress?.[t.keyName]?.value ?? s?.progress?.[t.type]?.value ?? 0;
            let failCount = 0;

            Logger.updateTask(q.id, { name: t.name, type: "VIDEO", cur, max: t.target, status: "RUNNING" });

            const startTime = Date.now();
            let calls = 0;
            let active = true;
            const stopFn = () => { active = false; };
            this.registerStop(q.id, stopFn);

            try {
                while (cur < t.target && active && !this.isStopped(q.id)) {
                    const speed = Math.max(1, Number(RUNTIME.speedMultiplier) || 1.75);
                    const delayMs = Math.round(rnd(7000, 9500) / speed);
                    await sleep(delayMs);
                    if (!active || this.isStopped(q.id)) return;

                    const elapsedSec = ((delayMs / 1000) * speed) + (Math.random() * 0.02 - 0.01);
                    cur += elapsedSec;
                    const payloadTs = Number(Math.min(t.target, cur).toFixed(6));

                    try {
                        const r = await Traffic.enqueue(`/quests/${q.id}/video-progress`, { timestamp: payloadTs });
                        if (!active || this.isStopped(q.id)) return;
                        calls++;
                        const serverVal = r?.body?.progress?.[t.keyName]?.value ?? r?.body?.progress?.WATCH_VIDEO?.value;
                        if (r?.body?.completed_at) {
                            cur = t.target;
                            break;
                        }
                        if (typeof serverVal === 'number') {
                            if (serverVal > cur) cur = Math.min(t.target, serverVal);
                            else if (cur >= t.target && serverVal < t.target) cur = serverVal;
                        }
                        failCount = 0;
                    } catch (e) {
                        if (!active || this.isStopped(q.id)) return;
                        failCount++;
                        const err = ErrorHandler.classify(e);
                        if (err.isClientError) {
                            Logger.log(`[Task] Video quest unavailable (HTTP ${err.status}). Skipping.`, 'warn');
                            return Tasks.failTask(q, t, `Client Error ${err.status}`);
                        }
                        if (failCount >= SYS.MAX_TASK_FAILURES) {
                            return Tasks.failTask(q, t, 'Too many network failures');
                        }
                        Logger.log(`[Task] VIDEO progress failed (${failCount}/${SYS.MAX_TASK_FAILURES}): ${err.message}`, 'debug');
                    }

                    Logger.updateTask(q.id, { name: t.name, type: "VIDEO", cur, max: t.target, status: "RUNNING" });

                    if (Date.now() - startTime > SYS.MAX_TIME) {
                        return Tasks.failTask(q, t, 'Timeout exceeded');
                    }
                }
                if (active && !this.isStopped(q.id)) {
                    Logger.log(`[Task] VIDEO "${t.name}" done in ${calls} API calls`, 'debug');
                    await Tasks.finish(q, t);
                }
            } finally {
                this.clearStop(q.id, stopFn);
            }
        },

        GAME(q, t, s) { return Tasks.generic(q, t, "GAME", "PLAY_ON_DESKTOP", s); },
        STREAM(q, t, s) { return Tasks.generic(q, t, "STREAM", "STREAM_ON_DESKTOP", s); },

        // shared path for GAME/STREAM. Injects a fake process and subscribes to heartbeat events.
        async generic(q, t, type, fallbackKey, s) {
            if (this.isStopped(q.id)) return;
            const key = t.keyName || fallbackKey;
            const gameData = await this.fetchGameData(t.appId, t.name);
            if (this.isStopped(q.id)) return;

            return new Promise(resolve => {
                if (this.isStopped(q.id)) { resolve(); return; }

                let pid;
                do { pid = rnd(2500, 12500) * 4; } while (Patcher.games.some(x => x.pid === pid));

                const game = {
                    id: gameData.id, name: gameData.name, icon: gameData.icon,
                    pid, pidPath: [pid], processName: gameData.name, start: Date.now(),
                    exeName: gameData.exeName, exePath: gameData.exePath, cmdLine: gameData.cmdLine,
                    executables: [{ os: 'win32', name: gameData.exeName, is_launcher: false }],
                    windowHandle: 0, fullscreenType: 0, overlay: true, sandboxed: false,
                    hidden: false, isLauncher: false
                };

                let cleanupHook;
                let cleaned = false;
                let spoofReleased = false;
                let safetyTimer;
                let watchdogTimer;
                let beats = 0;
                let failedBeats = 0;
                let consecutiveFailures = 0;
                let lastFailure = null;

                if (type === "STREAM") {
                    if (Mods.StreamStore) {
                        if (Tasks._streamSpoofs.size === 0) Tasks._streamReal = Mods.StreamStore.getStreamerActiveStreamMetadata;
                        Tasks._streamSpoofs.set(q.id, { id: gameData.id, pid, sourceName: gameData.name });
                        Tasks._syncStreamSpoof();
                    }
                    cleanupHook = () => {
                        if (Mods.StreamStore) {
                            Tasks._streamSpoofs.delete(q.id);
                            Tasks._syncStreamSpoof();
                        }
                    };
                } else {
                    Patcher.add(game);
                    cleanupHook = () => Patcher.remove(game);
                }

                const seeded = Tasks.readProgress(s, key);
                Logger.updateTask(q.id, { name: t.name, type, cur: seeded, max: t.target, status: "RUNNING" });
                Logger.log(`[Task] Started ${type}: ${gameData.name}`, 'info');

                const stopWatching = () => {
                    if (cleaned) return;
                    cleaned = true;
                    clearTimeout(safetyTimer);
                    clearTimeout(watchdogTimer);
                    try { Mods.Dispatcher?.unsubscribe(CONST.EVT.HEARTBEAT, check); } catch (e) {
                        Logger.log(`[Dispatcher] Unsubscribe failed: ${e.message}`, 'debug');
                    }
                    try { Mods.Dispatcher?.unsubscribe(CONST.EVT.HEARTBEAT_FAIL, onFail); } catch (e) {
                        Logger.log(`[Dispatcher] Unsubscribe failed: ${e.message}`, 'debug');
                    }
                };

                const abort = () => { finish(); resolve(); };

                const releaseSpoof = () => {
                    if (spoofReleased) return;
                    spoofReleased = true;
                    try { cleanupHook(); } catch (e) { Logger.log(`[Task] Cleanup: ${e.message}`, 'debug'); }
                    RUNTIME.cleanups.delete(abort);
                    Tasks.clearStop(q.id, abort);
                };

                const finish = () => { stopWatching(); releaseSpoof(); };

                const linger = async () => {
                    const maxMinutes = Number(RUNTIME.playSessionTailMin ?? 0);
                    if (!Number.isFinite(maxMinutes) || maxMinutes <= 0) return;
                    const maxMs = Math.round(maxMinutes * 60 * 1000);
                    const tailMs = rnd(Math.round(maxMs * 0.4), maxMs);
                    Logger.log(`[Task] Holding ${type} "${gameData.name}" for ${Math.round(tailMs / 1000)}s after completion.`, 'debug');
                    const step = 500;
                    for (let waited = 0; waited < tailMs && !Tasks.isStopped(q.id) && !spoofReleased; waited += step) {
                        await sleep(Math.min(step, tailMs - waited));
                    }
                };

                safetyTimer = setTimeout(() => {
                    if (!Tasks.isStopped(q.id)) Tasks.failTask(q, t, 'Timeout exceeded (25m)');
                    finish();
                    resolve();
                }, SYS.MAX_TIME);

                const armWatchdog = () => {
                    clearTimeout(watchdogTimer);
                    watchdogTimer = setTimeout(() => {
                        if (cleaned || Tasks.isStopped(q.id)) return;
                        const failureTail = failedBeats > 0
                            ? ` and ${failedBeats} failed beat(s), the last one ${lastFailure}`
                            : '';
                        Logger.log(beats === 0
                            ? (failedBeats > 0
                                ? `[Task] Discord never reported progress for "${t.name}". All ${failedBeats} heartbeat(s) it tried failed, the last one ${lastFailure}.`
                                : `[Task] Discord never reported progress for "${t.name}". It is not accepting the injected process on this client, so there is nothing to wait for.`)
                            : `[Task] Discord stopped reporting progress for "${t.name}" after ${beats} update(s)${failureTail}. Giving up instead of idling.`, 'err');
                        Tasks.failTask(q, t, failedBeats > 0
                            ? `No heartbeat from Discord (${failedBeats} failed beat(s))`
                            : 'No heartbeat from Discord');
                        finish();
                        resolve();
                    }, SYS.HEARTBEAT_GRACE);
                };
                armWatchdog();

                const check = (d) => {
                    if (Tasks.isStopped(q.id)) { finish(); resolve(); return; }
                    if (d?.questId !== q.id) return;

                    beats++;
                    consecutiveFailures = 0;
                    armWatchdog();
                    const prog = Tasks.readProgress(d.userStatus, key);
                    Logger.updateTask(q.id, {
                        name: t.name, type, cur: prog, max: t.target, status: "RUNNING",
                        serverCur: prog, serverAt: Date.now()
                    });

                    if (prog >= t.target) {
                        stopWatching();
                        Promise.resolve(Tasks.finish(q, t))
                            .then(linger)
                            .finally(() => { releaseSpoof(); resolve(); });
                    }
                };

                const onFail = (d) => {
                    if (Tasks.isStopped(q.id)) { finish(); resolve(); return; }
                    if (d?.questId !== q.id) return;

                    failedBeats++;
                    consecutiveFailures++;
                    lastFailure = describeHeartbeatError(d);

                    if (consecutiveFailures >= SYS.MAX_TASK_FAILURES) {
                        Logger.log(`[Task] Discord's heartbeat for "${t.name}" failed ${consecutiveFailures} times in a row: ${lastFailure}. Giving up rather than waiting out the watchdog.`, 'err');
                        Tasks.failTask(q, t, `Discord could not report progress (${lastFailure})`);
                        finish();
                        resolve();
                        return;
                    }

                    Logger.log(`[Task] Discord's heartbeat for "${t.name}" failed (${consecutiveFailures}/${SYS.MAX_TASK_FAILURES}): ${lastFailure}`, 'debug');
                    if (beats > 0) armWatchdog();
                };

                Mods.Dispatcher?.subscribe(CONST.EVT.HEARTBEAT, check);
                Mods.Dispatcher?.subscribe(CONST.EVT.HEARTBEAT_FAIL, onFail);
                RUNTIME.cleanups.add(abort);
                Tasks.registerStop(q.id, abort);
            });
        },

        // OAuth2 → discordsays.com bypass for ACHIEVEMENT_IN_ACTIVITY.
        // Discord trusts the activity backend to validate progress, so a forged
        // POST from an authorized session is accepted. Flow:
        //   1) /oauth2/authorize the quest's app (returns code in location URL)
        //   2) /applications/{appId}/proxy-tickets (returns proxy ticket)
        //   3) POST {appId}.discordsays.com/.proxy/acf/authorize {code} → DS token
        //   4) POST {appId}.discordsays.com/.proxy/acf/quest/progress {progress: target}
        //   5) /oauth2/tokens + DELETE to clean up the grant
        //
        // Steps 3-4 are blocked by Discord's renderer CSP (connect-src doesn't
        // include *.discordsays.com). _bypassPost picks the best available
        // transport that escapes CSP: VencordNative if our plugin is installed,
        // DiscordNative if it exposes anything, else direct fetch.
        // POST to a CSP-restricted URL via the best available transport.
        // Returns { ok, status, body } on success, throws { status, body } on HTTP error
        // and TypeError on CSP/network. Probes in order: localhost relay (no mod needed
        // see tools/orion-relay/), VencordNative plugin (CSP-free via IPC to main
        // process), DiscordNative HTTP candidates (if any exist), raw fetch.
        _relayUrl: 'http://127.0.0.1:43210',
        _relayProbe: null,
        _relayProbeAt: 0,
        RELAY_PROBE_TTL: 60000,   // re-probe after a minute instead of trusting one answer forever

        // Cache the in-flight probe promise so concurrent callers (video runs at
        // concurrency 2) all await the same result, instead of a second caller seeing
        // a half-set flag and getting undefined (falsy) back. Cached for a TTL rather than
        // for the whole run: a permanent cache meant a relay started mid-run was never
        // picked up, and a relay that died was still treated as available.
        _probeRelay() {
            if (this._relayProbe && Date.now() - this._relayProbeAt < this.RELAY_PROBE_TTL) return this._relayProbe;
            this._relayProbeAt = Date.now();
            return this._relayProbe = (async () => {
                try {
                    const r = await Promise.race([
                        fetch(`${this._relayUrl}/health`, { method: 'GET', redirect: 'error' }),
                        new Promise((_, reject) => setTimeout(() => reject(new Error('probe timeout')), 800))
                    ]);
                    if (!RUNTIME.running) return false;
                    if (r.ok) Logger.log('[Bypass] Orion Relay detected on 127.0.0.1:43210.', 'info');
                    return r.ok;
                } catch (_) {
                    return false;
                }
            })();
        },

        async _bypassPost(url, headers, jsonBody) {
            // 1) Localhost relay (tools/orion-relay/). CSP allows http://127.0.0.1:*,
            //    the relay forwards to discordsays.com from outside the browser sandbox.
            //    This is the no-mod path: standalone userscript + tiny helper.
            const relayAvailable = await this._probeRelay();
            if (!RUNTIME.running) throw new Error('Shutdown');
            if (relayAvailable) {
                let r;
                try {
                    r = await fetch(`${this._relayUrl}/proxy`, {
                        method: 'POST',
                        // X-Orion-Relay is required by the relay so that a browser can never
                        // reach /proxy as an unpreflighted "simple request". Without it, any
                        // open tab could drive the relay by posting text/plain. Relay >= v4.11.3
                        // refuses the POST if it is missing.
                        headers: { 'Content-Type': 'application/json', 'X-Orion-Relay': '1' },
                        body: JSON.stringify({ url, headers, body: jsonBody }),
                        redirect: 'error'
                    });
                    if (!RUNTIME.running) throw new Error('Shutdown');
                } catch (e) {
                    if (!RUNTIME.running) throw e;
                    // relay went away between probe and POST, so drop the cached answer and let
                    // the next transport try, instead of failing the whole bypass on a dead port
                    this._relayProbe = null;
                    Logger.log(`[Bypass] Relay stopped responding, trying other transports: ${e?.message ?? e}`, 'debug');
                }
                if (r) {
                    if (!r.ok) {
                        const body = await r.text();
                        if (!RUNTIME.running) throw new Error('Shutdown');
                        // A relay older than v4.11.3 does not know the header and answers 403.
                        // That is a stale helper, not a failed bypass, so say which one it is
                        // and let the other transports try instead of failing the quest.
                        if (r.status === 403 && body.includes('X-Orion-Relay')) {
                            this._relayProbe = null;
                            Logger.log('[Bypass] The running Orion Relay is out of date. Update it from tools/orion-relay/ (it now requires the X-Orion-Relay header so a web page cannot drive it). Trying other transports.', 'warn');
                            r = null;
                        } else {
                            throw { status: r.status, body };
                        }
                    }
                }
                if (r) {
                    const result = await r.json();
                    if (!RUNTIME.running) throw new Error('Shutdown');
                    if (!result.ok) throw { status: result.status, body: result.body };
                    return result;
                }
            }

            // 2) Vencord plugin native module. Works if the user has the OrionQuests Vencord plugin
            //    installed (`native.ts` at the repo root). Routes through Electron main process.
            try {
                const helper = window.VencordNative?.pluginHelpers?.OrionQuests;
                if (helper) {
                    const u = new URL(url);
                    const appId = u.hostname.split('.')[0];
                    const questId = headers['X-Discord-Quest-ID'];
                    const referrer = headers['Referer'];
                    if (u.pathname.endsWith('/acf/authorize')) {
                        const { code } = JSON.parse(jsonBody);
                        const r = await helper.discordsaysAuthorize({ appId, questId, authCode: code, referrer });
                        if (!RUNTIME.running) throw new Error('Shutdown');
                        if (!r.ok) throw { status: r.status, body: r.body };
                        return { ok: true, status: r.status, body: r.body };
                    }
                    if (u.pathname.endsWith('/acf/quest/progress')) {
                        const { progress } = JSON.parse(jsonBody);
                        const token = headers['X-Auth-Token'];
                        const r = await helper.discordsaysProgress({ appId, questId, token, target: progress, referrer });
                        if (!RUNTIME.running) throw new Error('Shutdown');
                        if (!r.ok) throw { status: r.status, body: r.body };
                        return { ok: true, status: r.status, body: r.body };
                    }
                }
            } catch (e) {
                if (!RUNTIME.running) throw e;
                if (e?.status) throw e;
                Logger.log(`[Bypass] VencordNative path errored: ${e?.message ?? e}`, 'debug');
            }

            // 3) DiscordNative HTTP probe. Best-effort, since no documented method exists,
            //    but new Discord builds occasionally expose one. We probe several
            //    plausible paths and use the first that's a callable function.
            const dn = window.DiscordNative;
            if (dn) {
                // Only members that plausibly *are* an HTTP client. fileManager.fetchURL and
                // processUtils.fetch were in this list, and neither is one: the first retrieves
                // a URL into the file layer (a write or a save dialog, not a POST) and the second
                // belongs to process management. Calling privileged IPC speculatively with a
                // POST-shaped argument risks a side effect the status-shape check can't even see.
                const probes = [
                    () => dn.http?.makeRequest,
                    () => dn.app?.makeRequest,
                ];
                for (const probe of probes) {
                    if (!RUNTIME.running) throw new Error('Shutdown');
                    try {
                        const fn = probe();
                        if (typeof fn === 'function') {
                            const r = await fn.call(dn, { method: 'POST', url, headers, body: jsonBody });
                            if (!RUNTIME.running) throw new Error('Shutdown');
                            if (r && (r.status || r.statusCode)) {
                                const status = r.status ?? r.statusCode;
                                return { ok: status >= 200 && status < 300, status, body: r.body ?? r.responseText ?? '' };
                            }
                        }
                    } catch (e) {
                        if (!RUNTIME.running) throw e;
                    }
                }
            }

            // 4) Direct fetch. Works on web Discord (no CSP) or relaxed clients.
            //    CSP-blocked on Discord Desktop: throws TypeError "Failed to fetch".
            //    redirect:'error' so a 3xx from discordsays can't bounce our auth token
            //    and proxy-ticket Referer to an arbitrary host.
            if (!RUNTIME.running) throw new Error('Shutdown');
            const res = await fetch(url, { method: 'POST', headers, body: jsonBody, redirect: 'error' });
            if (!RUNTIME.running) throw new Error('Shutdown');
            const body = await res.text();
            if (!RUNTIME.running) throw new Error('Shutdown');
            if (!res.ok) throw { status: res.status, body };
            return { ok: true, status: res.status, body };
        },

        async bypassAchievement(q, t) {
            // taskConfigV2 moved the app off config.application and onto the task, so reading
            // the legacy field alone resolves null on every current quest and this bailed out
            // before it ever tried. t.appId already carries whatever Tasks.appIdFor resolved,
            // so prefer it and keep the legacy read as the last fallback (issue #43).
            const appId = t.appId || q.config?.application?.id;
            let reason = null;
            if (!appId) {
                reason = 'this quest carries no application id, so there is nothing to authorize against';
                return { ok: false, reason };
            }
            // appId is interpolated straight into discordsays URLs. Refuse anything
            // non-numeric so a malformed/hostile id can't redirect the request elsewhere.
            if (!/^\d+$/.test(String(appId))) {
                reason = `the quest's application id ("${appId}") is not numeric, so it was refused before any request went out`;
                Logger.log(`[Bypass] Refusing non-numeric appId "${appId}".`, 'warn');
                return { ok: false, reason };
            }

            // Snapshot the grants this app already has BEFORE we authorize, so cleanup
            // revokes only the grant we create and never one the user made themselves.
            // The snapshot is a PRECONDITION: if it fails we abort before authorizing, so we
            // never create a grant we can't later identify and revoke.
            let preGrantIds;
            try {
                const before = await Mods.API.get({ url: '/oauth2/tokens' });
                if (!RUNTIME.running) return { ok: false, reason };
                preGrantIds = new Set((before?.body || []).filter(tk => tk.application?.id === appId).map(tk => tk.id));
            } catch (e) {
                if (!RUNTIME.running) return { ok: false, reason };
                Logger.log(`[Bypass] Couldn't snapshot existing grants; aborting so we never leave an un-revocable authorization: ${e?.message}`, 'warn');
                return { ok: false, reason };
            }

            try {
                // Consent gate: never OAuth-authorize a third-party app without the user's
                // explicit, informed OK. Resolve the app's display name for the prompt; a
                // decline aborts before the irreversible authorize. preGrantIds is already a
                // Set here (snapshot failure returned above), so no grant leaks on decline.
                let appName = null;
                try {
                    const a = await Mods.API.get({ url: `/applications/public?application_ids=${appId}` });
                    if (!RUNTIME.running) return { ok: false, reason };
                    appName = a?.body?.[0]?.name ?? null;
                } catch (_) {
                    if (!RUNTIME.running) return { ok: false, reason };
                }
                const consented = await Consent.ask(appId, appName);
                if (!RUNTIME.running) return { ok: false, reason };
                if (!consented) {
                    Logger.log(`[Bypass] Consent declined for "${t.name}". Not authorizing the app.`, 'warn');
                    return { ok: false, reason };
                }

                Logger.log(`[Bypass] Trying Discord Says auth flow for "${t.name}"...`, 'info');

                const authRes = await Mods.API.post({
                    url: '/oauth2/authorize',
                    query: {
                        response_type: 'code',
                        client_id: appId,
                        scope: 'identify applications.commands applications.entitlements'
                    },
                    body: {
                        permissions: '0',
                        authorize: true,
                        integration_type: 1,
                        location_context: { guild_id: '10000', channel_id: '10000', channel_type: 10000 }
                    }
                });
                if (!RUNTIME.running) return { ok: false, reason };
                const location = authRes?.body?.location;
                if (!location) throw new Error('no location in /oauth2/authorize response');
                const authCode = new URL(location).searchParams.get('code');
                if (!authCode) throw new Error('no code in authorize location');

                const ticketRes = await Mods.API.post({ url: `/applications/${appId}/proxy-tickets`, body: {} });
                if (!RUNTIME.running) return { ok: false, reason };
                const proxyTicket = ticketRes?.body?.ticket;
                if (!proxyTicket) throw new Error('no proxy ticket');

                const referrer = `https://${appId}.discordsays.com/?instance_id=example-cl-instance&platform=desktop&discord_proxy_ticket=${encodeURIComponent(proxyTicket)}`;

                const dsAuthRes = await Tasks._bypassPost(
                    `https://${appId}.discordsays.com/.proxy/acf/authorize`,
                    { 'Content-Type': 'application/json', 'X-Auth-Token': '', 'X-Discord-Quest-ID': q.id, 'Referer': referrer },
                    JSON.stringify({ code: authCode })
                );
                if (!RUNTIME.running) return { ok: false, reason };
                let dsToken;
                try { dsToken = JSON.parse(dsAuthRes.body)?.token; }
                catch { throw new Error('discordsays returned non-JSON: ' + String(dsAuthRes.body).slice(0, 120)); }
                if (!dsToken) throw new Error('no discordsays token');

                await Tasks._bypassPost(
                    `https://${appId}.discordsays.com/.proxy/acf/quest/progress`,
                    { 'Content-Type': 'application/json', 'X-Auth-Token': dsToken, 'X-Discord-Quest-ID': q.id, 'Referer': referrer },
                    JSON.stringify({ progress: t.target })
                );
                if (!RUNTIME.running) return { ok: false, reason };

                Logger.log(`[Bypass] Success. "${t.name}" completed via Discord Says.`, 'success');
                return { ok: true, reason: null };
            } catch (e) {
                if (!RUNTIME.running) return { ok: false, reason };
                // Discord renderer CSP blocks connect-src to *.discordsays.com. fetch() throws
                // TypeError "Failed to fetch" without a status. There's no userscript workaround
                // for this: the bypass needs a main-process HTTP client (Vencord plugin native module).
                if (e instanceof TypeError && /failed to fetch|networkerror/i.test(e.message)) {
                    Logger.log(`[Bypass] Discord's CSP blocks the script from reaching discordsays.com. Use the Vencord plugin port for the auto-bypass, since a userscript cannot bypass CSP. Skipping "${t.name}".`, 'warn');
                    return { ok: false, reason };
                }
                // Discord's API client rejects with {status, body:{code,message}}, not Error, so stringify properly
                const code = e?.body?.code;
                // 50165 = Cannot launch Age-Gated Activity: age-gated or delisted
                if (code === 50165) {
                    reason = 'the activity is age-gated or delisted, so Discord refuses the proxy ticket on this account';
                    Logger.log(`[Bypass] "${t.name}" can't be launched (age-gated or delisted). Discord blocks the proxy ticket, so there is nothing we can do.`, 'warn');
                    return { ok: false, reason };
                }
                const parts = [];
                if (e?.status) parts.push(`HTTP ${e.status}`);
                if (code) parts.push(`code ${code}`);
                if (e?.body?.message) parts.push(e.body.message);
                else if (e?.message) parts.push(e.message);
                else if (typeof e === 'string') parts.push(e);
                else if (e) { try { parts.push(JSON.stringify(e).slice(0, 200)); } catch { parts.push(String(e)); } }
                reason = `the Discord Says bypass failed (${parts.join(', ') || 'unknown error'})`;
                Logger.log(`[Bypass] Failed: ${parts.join(', ') || 'unknown'}`, 'warn');
                return { ok: false, reason };
            } finally {
                // Revoke ONLY the grant we created, diffed against the pre-flow snapshot.
                // Deliberately not gated on RUNTIME.running: a request sent before STOP may
                // already have created a grant that still needs compensating cleanup.
                if (preGrantIds) {
                    try {
                        const after = await Mods.API.get({ url: '/oauth2/tokens' });
                        const ours = (after?.body || []).filter(tk => tk.application?.id === appId && !preGrantIds.has(tk.id));
                        for (const g of ours) await Mods.API.del({ url: `/oauth2/tokens/${g.id}` });
                    } catch (e) {
                        Logger.log(`[Bypass] Deauthorize cleanup non-fatal: ${e?.message}`, 'debug');
                    }
                }
            }
        },

        // ACHIEVEMENT_IN_ACTIVITY. Target is usually 1 (a milestone, not seconds).
        // 1) heartbeat spoof (works for some quests)
        // 2) discordsays OAuth bypass (silver bullet)
        // 3) skip on failure, with no 25-minute passive wait
        async ACHIEVEMENT(q, t) {
            if (this.isStopped(q.id)) return;
            Logger.updateTask(q.id, { name: t.name, type: "ACHIEVEMENT", cur: 0, max: t.target, status: "RUNNING" });

            let active = true;
            const stopFn = () => { active = false; };
            this.registerStop(q.id, stopFn);

            try {
                const key = buildStreamKey();

                if (key) {
                    Logger.log(`[Task] Attempting heartbeat spoofing for "${t.name}"...`, 'info');
                    const beat = { stream_key: key, application_id: String(t.appId || ''), terminal: false };
                    let cur = 0;
                    let failCount = 0;

                    while (cur < t.target && active && !this.isStopped(q.id)) {
                        try {
                            const r = await Traffic.enqueue(`/quests/${q.id}/heartbeat`, beat);
                            if (!active || this.isStopped(q.id)) return;
                            cur = r?.body?.progress?.[t.keyName]?.value ?? r?.body?.progress?.ACHIEVEMENT_IN_ACTIVITY?.value ?? cur;
                            Logger.updateTask(q.id, { name: t.name, type: "ACHIEVEMENT", cur, max: t.target, status: "RUNNING" });
                            failCount = 0;

                            if (cur >= t.target) {
                                try { await Traffic.enqueue(`/quests/${q.id}/heartbeat`, { ...beat, terminal: true }); }
                                catch (_) { }
                                break;
                            }
                        } catch (e) {
                            if (!active || this.isStopped(q.id)) return;
                            failCount++;
                            const err = ErrorHandler.classify(e);
                            if (err.isClientError) {
                                Logger.log(`[Achievement] Heartbeat rejected (HTTP ${err.status}). Trying Discord Says bypass.`, 'warn');
                                break;
                            }
                            if (failCount >= SYS.MAX_TASK_FAILURES) {
                                Logger.log(`[Achievement] Too many failures. Trying Discord Says bypass.`, 'warn');
                                break;
                            }
                        }
                        await sleep(rnd(19000, 22000));
                    }

                    if (cur >= t.target && active && !this.isStopped(q.id)) return await Tasks.finish(q, t);
                }

                if (!active || this.isStopped(q.id)) return;
                const bypass = await Tasks.bypassAchievement(q, t);
                if (!active || this.isStopped(q.id)) return;
                if (bypass.ok) return await Tasks.finish(q, t);

                Logger.log(`[Task] Skipping "${t.name}". No auto-completion path worked (heartbeat rejected, bypass blocked). Likely age-gated/delisted on your account.`, 'warn');
                return Tasks.failTask(q, t, bypass.reason ?? 'no auto-completion path worked');
            } finally {
                this.clearStop(q.id, stopFn);
            }
        },

        // heartbeat loop against a voice channel to simulate activity participation
        async ACTIVITY(q, t) {
            if (this.isStopped(q.id)) return;
            const key = buildStreamKey();
            if (!key) {
                return Tasks.failTask(q, t, 'No voice channel found');
            }

            const beat = { stream_key: key, application_id: String(t.appId || ''), terminal: false };
            let cur = 0;
            let failCount = 0;
            let stalledBeats = 0;
            Logger.updateTask(q.id, { name: t.name, type: "ACTIVITY", cur, max: t.target, status: "RUNNING" });

            const startTime = Date.now();
            let active = true;
            const stopFn = () => { active = false; };
            this.registerStop(q.id, stopFn);

            try {
                while (cur < t.target && active && !this.isStopped(q.id)) {
                    try {
                        const r = await Traffic.enqueue(`/quests/${q.id}/heartbeat`, beat);
                        if (!active || this.isStopped(q.id)) return;
                        const reported = r?.body?.progress?.[t.keyName]?.value ?? r?.body?.progress?.PLAY_ACTIVITY?.value;
                        if (typeof reported === 'number') { cur = reported; stalledBeats = 0; }
                        else if (++stalledBeats >= SYS.MAX_TASK_FAILURES) return Tasks.failTask(q, t, 'Discord credited no progress');
                        Logger.updateTask(q.id, { name: t.name, type: "ACTIVITY", cur, max: t.target, status: "RUNNING" });
                        failCount = 0;
                        if (cur >= t.target) {
                            try { await Traffic.enqueue(`/quests/${q.id}/heartbeat`, { ...beat, terminal: true }); }
                            catch (e) { Logger.log(`[ACTIVITY] Final heartbeat failed: ${e?.message}`, 'debug'); }
                            break;
                        }
                    } catch (e) {
                        if (!active || this.isStopped(q.id)) return;
                        failCount++;
                        const err = ErrorHandler.classify(e);
                        if (err.isClientError) {
                            Logger.log(`[Task] Activity quest unavailable (HTTP ${err.status}). Skipping.`, 'warn');
                            return Tasks.failTask(q, t, `Client Error ${err.status}`);
                        }
                        if (failCount >= SYS.MAX_TASK_FAILURES) {
                            return Tasks.failTask(q, t, 'Too many network failures');
                        }
                        Logger.log(`[Task] ACTIVITY heartbeat failed (${failCount}/${SYS.MAX_TASK_FAILURES}): ${err.message}`, 'debug');
                    }

                    if (Date.now() - startTime > SYS.MAX_TIME) {
                        return Tasks.failTask(q, t, 'Timeout exceeded');
                    }
                    const speed = Math.max(1, Number(RUNTIME.speedMultiplier) || 1.75);
                    await sleep(Math.round(rnd(19000, 22000) / speed));
                }
                if (active && !this.isStopped(q.id) && cur >= t.target) await Tasks.finish(q, t);
            } finally {
                this.clearStop(q.id, stopFn);
            }
        },

        async finish(q, t) {
            Logger.updateTask(q.id, { name: t.name, type: t.type, cur: t.target, max: t.target, status: "COMPLETED" });
            // The one place the run knows a quest finished because of its own work.
            recordOutcome(Tasks.outcomes, q.id, 'completed');
            Logger.log(`[Task] Completed "${t.name}"!`, 'success');
            Sound.play('tick');

            try {
                if (typeof Notification !== 'undefined') {
                    // ask lazily on the first completion, not on paste (a permission prompt
                    // before the user has even picked a quest is intrusive).
                    if (Notification.permission === 'default') { try { await Notification.requestPermission(); } catch (_) { } }
                    if (Notification.permission === 'granted') {
                        new Notification("Orion: Quest Completed", { body: t.name, icon: "https://cdn.discordapp.com/emojis/1120042457007792168.webp", tag: `orion-${q.id}` });
                    }
                }
            } catch (e) { Logger.log(`[Notification] ${e.message}`, 'debug'); }

            let claimState = null;
            if (RUNTIME.autoClaim) {
                try {
                    await sleep(rnd(2500, 6000));
                    if (!RUNTIME.running) return;
                    // optimistic claim. Try without captcha; if challenged, prompt user to claim in Discord UI.
                    const claimRes = await this.claimReward(q.id);

                    if (claimRes?.body?.claimed_at) {
                        Logger.log(`[Claim] Reward for "${t.name}" claimed automatically!`, 'success');
                        Logger.updateTask(q.id, { name: t.name, type: t.type, cur: t.target, max: t.target, status: "CLAIMED" });
                        setTimeout(() => Logger.removeTask(q.id), 2000);  // ms before clearing finished tasks
                        return;
                    }
                } catch (e) {
                    // captcha required or other error, so fall through to manual action
                    const needsCaptcha = e?.body?.captcha_key || e?.body?.captcha_sitekey;
                    if (needsCaptcha) {
                        claimState = 'FAILED';
                        Logger.log(`[Claim] Captcha required for "${t.name}". Complete it directly in Discord's Quests page.`, 'warn');
                    } else {
                        Logger.log(`[Claim] Auto-claim failed for "${t.name}": ${e?.body?.message ?? e?.message}`, 'err');
                    }
                }
            }

            // show claim or open-quests button instead of auto-removing
            Logger.updateTask(q.id, { name: t.name, type: t.type, cur: t.target, max: t.target, status: "COMPLETED", claimable: true, claimState, questId: q.id });
        }
    };

    /* ── webpack module extraction ───────────────────────────────
       Uses getName() as a stable discriminator for Flux stores.
       Real stores return their name (e.g. "QuestStore"), fakes
       return "[object Object]". No hardcoded property paths needed.
       Dispatcher and API use structural checks instead.
    ── ── ── ── ── ── ── ── ── ── ── ── ── ── ── ── ── ── ── ── */

    /* Adapter over Discord's protobuf user settings, used to flip status.showCurrentGame
       for HIDE_ACTIVITY. Deliberately not going through Vencord's UserSettingsAPI: that
       one throws unless the *calling plugin* declared it as a dependency, and a console
       script has no plugin manifest. The proto action creators are identified by
       ProtoClass.typeName (Vencord's own discriminator) or the updateAsync+type===1 pair
       (BetterDiscord's), and the BoolValue wrapper by its proto typeName. The setting
       fields are wrapper messages, not raw booleans. */
    function findShowCurrentGameSetting(moduleCache) {
        if (!moduleCache) return undefined;

        let actions, delay, BoolValue;
        for (const m of Object.values(moduleCache)) {
            try {
                const exp = m?.exports;
                if (!exp || typeof exp !== 'object') continue;

                for (const key of Object.keys(exp)) {
                    const p = exp[key];
                    if (!p) continue;

                    // Match by proto typeName over any export, not by an export named BoolValue:
                    // the key is minified on some builds, and then a name-only lookup misses and
                    // the write below throws. This is BetterDiscord's discriminator.
                    if (!BoolValue && typeof p.create === 'function'
                        && String(p.typeName ?? '').includes('Bool')) BoolValue = p;

                    if (!actions && typeof p.updateAsync === 'function'
                        && (p.ProtoClass?.typeName?.endsWith('.PreloadedUserSettings') || p.type === 1)) {
                        actions = p;
                        // enum member name varies; 0 is the "act now" delay every build accepts
                        delay = exp.UserSettingsDelay?.INFREQUENT_USER_ACTION ?? 0;
                    }
                }
                if (actions && BoolValue) break;  // module cache is large, so stop once both are in hand
            } catch { }
        }
        if (!actions) return undefined;
        if (!BoolValue) Logger.log('[Patcher] BoolValue proto type not found. Hiding activity will only work if the setting already exists.', 'debug');

        return {
            // undefined when the shape moved. Callers treat that as "unknown, assume on".
            getSetting: () => actions.getCurrentValue?.()?.status?.showCurrentGame?.value,
            updateSetting: value => actions.updateAsync('status', settings => {
                if (settings.showCurrentGame && typeof settings.showCurrentGame.value === 'boolean') {
                    settings.showCurrentGame.value = value;
                } else if (BoolValue) {
                    settings.showCurrentGame = BoolValue.create({ value });
                } else {
                    throw new Error('BoolValue proto type not found');
                }
            }, delay)
        };
    }

    function loadModules() {
        try {
            // === VENCORD USAGE ===
            if (typeof window.Vencord !== 'undefined' && window.Vencord.Webpack) {
                Logger.log('[System] Vencord detected. Using Vencord Webpack API...', 'info');
                const W = window.Vencord.Webpack;

                let routerModule;
                try {
                    const m = W.findByCode('transitionTo -');
                    if (m) {
                        for (const prop of [m, m.default, ...Object.values(m)]) {
                            if (typeof prop === 'function' && prop.toString().includes('transitionTo -')) {
                                routerModule = { transitionTo: prop };
                                break;
                            }
                        }
                    }
                } catch (e) { }

                Mods = {
                    QuestStore: W.findStore('QuestStore') || W.findStore('QuestsStore'),
                    RunStore: W.findStore('RunningGameStore'),
                    StreamStore: W.findStore('ApplicationStreamingStore'),
                    ChanStore: W.findStore('ChannelStore'),
                    GuildChanStore: W.findStore('GuildChannelStore'),
                    UserStore: W.findStore('UserStore'),
                    OrbStore: W.findStore('VirtualCurrencyStore'),
                    Premium: W.findByProps('canUseMoreQuestOrbs', 'canUseShopDiscounts'),
                    Dispatcher: W.Common?.FluxDispatcher || W.findByProps('dispatch', 'subscribe', 'flushWaitQueue'),
                    API: W.Common?.RestAPI || W.findByProps('get', 'post', 'del'),
                    Router: routerModule,
                    // Vencord exposes the raw webpack require, so the same cache scan works here
                    ShowCurrentGame: findShowCurrentGameSetting(W.cache || W.wreq?.c)
                };

                const required = ['QuestStore', 'API', 'Dispatcher', 'RunStore'];
                const missing = required.filter(k => !Mods[k]);

                if (missing.length === 0) {
                    const optional =['StreamStore', 'ChanStore', 'GuildChanStore', 'Router'];
                    optional.forEach(k => { if (!Mods[k]) Logger.log(`[System] Optional module '${k}' not found. Features may be limited.`, 'warn'); });

                    Patcher.init(Mods.RunStore);
                    return true;
                }
                Logger.log(`[System] Vencord extraction missed: ${missing.join(', ')}. Falling back to native...`, 'warn');
            }

            // === NATIVE FALLBACK (Canary / PTB without mods) ===
            if (typeof webpackChunkdiscord_app === 'undefined') {
                throw new Error("Webpack chunk not found - is this running inside Discord?");
            }

            // The push callback fires once per registered webpack runtime. Discord ships
            // Sentry's stripped runtime alongside the real one, and Sentry's `req.c` is tiny.
            // Pick the require with the largest cache so we ignore the Sentry instance.
            let req;
            webpackChunkdiscord_app.push([[Symbol()], {}, (r) => {
                const cur = Object.keys(req?.c || {}).length;
                const incoming = Object.keys(r?.c || {}).length;
                if (incoming > cur) req = r;
            }]);
            webpackChunkdiscord_app.pop();

            if (!req?.c) throw new Error("Module registry not available - Discord build incompatible (see issue #20)");

            const modules = Object.values(req.c);

            // real Flux stores have constructor.displayName set to their class name
            // fakes have displayName "Object". This check never triggers Proxy traps.
            function findStore(storeName) {
                for (const m of modules) {
                    try {
                        const exp = m?.exports;
                        if (!exp || typeof exp !== 'object') continue;
                        for (const key of Object.keys(exp)) {
                            const prop = exp[key];
                            if (prop && typeof prop === 'object'
                                && prop.__proto__?.constructor?.displayName === storeName) {
                                return prop;
                            }
                        }
                    } catch { }
                }
                return undefined;
            }

            // Dispatcher has _subscriptions + subscribe on proto, no valid getName
            function findDispatcher() {
                for (const m of modules) {
                    try {
                        const exp = m?.exports;
                        if (!exp || typeof exp !== 'object') continue;
                        for (const key of Object.keys(exp)) {
                            const prop = exp[key];
                            if (prop && prop._subscriptions
                                && typeof prop.subscribe === 'function'
                                && typeof prop.dispatch === 'function'
                                && typeof prop.__proto__?.flushWaitQueue === 'function') {
                                return prop;
                            }
                        }
                    } catch { }
                }
                return undefined;
            }

            // Discord's API client has .del (not .delete), which distinguishes it
            // from generic HTTP wrappers. Also has get/post/put/patch as own props.
            function findAPI() {
                for (const m of modules) {
                    try {
                        const exp = m?.exports;
                        if (!exp || typeof exp !== 'object') continue;
                        for (const key of Object.keys(exp)) {
                            const prop = exp[key];
                            if (prop && typeof prop.get === 'function'
                                && typeof prop.post === 'function'
                                && typeof prop.del === 'function'
                                && !prop._dispatcher) {
                                return prop;
                            }
                        }
                    } catch { }
                }
                return undefined;
            }

            // Navigation functions are exported standalone and minified.
            // transitionTo is identified by searching its source code for the "transitionTo -" signature.
            function findRouter() {
                for (const m of modules) {
                    try {
                        const exp = m?.exports;
                        if (!exp) continue;

                        for (const prop of [exp, exp.default, ...Object.values(exp)]) {
                            if (typeof prop === 'function' && prop.toString().includes('transitionTo -')) {
                                return { transitionTo: prop };
                            }
                        }
                    } catch { }
                }
                return undefined;
            }

            // Discord's premium feature checks sit on one plain object of named functions.
            // Two of them together are specific enough; nothing else exports both.
            function findPremiumFeatures() {
                for (const m of modules) {
                    try {
                        const exp = m?.exports;
                        if (!exp || typeof exp !== 'object') continue;
                        for (const prop of [exp, ...Object.values(exp)]) {
                            if (prop && typeof prop.canUseMoreQuestOrbs === 'function'
                                && typeof prop.canUseShopDiscounts === 'function') {
                                return prop;
                            }
                        }
                    } catch { }
                }
                return undefined;
            }

            Mods = {
                QuestStore: findStore('QuestStore'),
                RunStore: findStore('RunningGameStore'),
                StreamStore: findStore('ApplicationStreamingStore'),
                ChanStore: findStore('ChannelStore'),
                GuildChanStore: findStore('GuildChannelStore'),
                UserStore: findStore('UserStore'),
                OrbStore: findStore('VirtualCurrencyStore'),
                Premium: findPremiumFeatures(),
                Dispatcher: findDispatcher(),
                API: findAPI(),
                Router: findRouter(),
                ShowCurrentGame: findShowCurrentGameSetting(req.c)
            };

            const required = ['QuestStore', 'API', 'Dispatcher', 'RunStore'];
            const missing = required.filter(k => !Mods[k]);
            if (missing.length > 0) throw new Error(`Core modules not found: ${missing.join(', ')}`);

            const optional = ['StreamStore', 'ChanStore', 'GuildChanStore', 'Router'];
            optional.forEach(k => { if (!Mods[k]) Logger.log(`[System] Optional module '${k}' not found. Features may be limited.`, 'warn'); });
            Patcher.init(Mods.RunStore);
            return true;
        } catch (e) {
            Logger.log(`[System] Module loading error: ${e.message ?? e}`, 'err');
            console.error(e);
            return false;
        }
    }

    /* ── main loop ─────────────────────────────────────────────── */

    // run async tasks concurrently (0 / Infinity = unlimited / all at the same time)
    async function runConcurrent(tasks, limit) {
        const cap = (!limit || limit <= 0) ? Infinity : limit;
        const executing = new Set();

        for (const task of tasks) {
            if (!RUNTIME.running) break;

            const p = task().finally(() => executing.delete(p));
            executing.add(p);

            await sleep(cap === Infinity ? rnd(60, 180) : rnd(800, 1800));

            if (executing.size >= cap) {
                await Promise.race(executing);
            }
        }

        return Promise.allSettled(executing);
    }

    async function main() {
        let sessionUserId = null;
        let runGeneration = 0;

        window.__orionCtl = {
            idle: false,
            userId: null,
            stopImmediate: () => Logger.shutdown(true),
            isAccountChanged: () => {
                try {
                    const cur = Mods.UserStore?.getCurrentUser?.()?.id ?? null;
                    return !!(sessionUserId && cur && cur !== sessionUserId);
                } catch {
                    return false;
                }
            }
        };

        Logger.init();

        if (!loadModules()) {
            if (window.__orionCtl) window.__orionCtl.idle = true;
            window.orionLock = false;
            Logger.showNotice({
                title: 'Could not connect to Discord internals',
                message: 'Core Discord modules were not found. On vanilla Discord Stable, use Vencord or Discord Canary/PTB.',
                tone: 'err',
                showRescan: true
            });
            return;
        }

        const getQuests = () => {
            const q = Mods.QuestStore?.quests;
            if (!q) return [];
            return q instanceof Map ? [...q.values()] : Object.values(q);
        };

        const runCycleSession = async (gen) => {
            if (gen !== runGeneration) return;
            RUNTIME.running = true;
            window.orionLock = true;
            if (window.__orionCtl) window.__orionCtl.idle = false;
            Tasks.resetState();

            const user = Mods.UserStore?.getCurrentUser?.() ?? null;
            sessionUserId = user?.id ?? null;
            if (window.__orionCtl) window.__orionCtl.userId = sessionUserId;
            Logger.setUser(user);

            // Wait for Discord to hydrate QuestStore for this account (e.g. after boot or account switch)
            if (!getQuests().length) {
                Logger.log('[System] Waiting for Discord to send quest list for this account...', 'info');
                const body = document.getElementById('orion-body');
                if (body) body.innerHTML = `<div style="text-align:center; padding:30px; color:var(--text-muted,#949ba4); font-size:12px; font-weight:600;">Loading quests for ${esc(user?.username ? '@' + user.username : 'account')}...</div>`;
                for (let waited = 0; waited < 20000 && !getQuests().length && RUNTIME.running && gen === runGeneration; waited += 250) {
                    const nowUid = Mods.UserStore?.getCurrentUser?.()?.id ?? null;
                    if (sessionUserId && nowUid && nowUid !== sessionUserId) break;
                    await sleep(250);
                }
            }
            if (!RUNTIME.running || gen !== runGeneration) return;

            const allQuests = getQuests();
            let quests = allQuests.filter(q =>
                !q.userStatus?.completedAt
                && notExpired(q)
                && q.id !== CONST.ID
                && !Tasks.skipped.has(q.id)
            );

            if (!quests.length) {
                if (window.__orionCtl) window.__orionCtl.idle = true;
                window.orionLock = false;
                if (!allQuests.length) {
                    Logger.log('[System] Discord has not sent a quest list for this account yet.', 'warn');
                    Logger.showNotice({
                        title: 'No quests loaded yet',
                        message: 'Discord has not populated the quest list for this account yet. Click GO TO QUESTS, wait a couple seconds for Discord to load it, then click RESCAN.',
                        tone: 'warn',
                        showGoToQuests: true,
                        showRescan: true
                    });
                } else {
                    Logger.log('[System] All available quests on this account are completed!', 'success');
                    Logger.showNotice({
                        title: 'No active quests',
                        message: `Checked ${allQuests.length} quest(s) on this account — all eligible quests are already completed or expired.`,
                        tone: 'success',
                        showGoToQuests: true,
                        showRescan: true
                    });
                }
                return;
            }

            // Seed Orb metadata for AUTO_START mode too so dashboard cards always display reward chips
            const boosted = canUseMoreQuestOrbs();
            for (const q of quests) {
                if (!Logger.questMeta.has(q.id)) {
                    const orbs = orbReward(q.config);
                    Logger.questMeta.set(q.id, {
                        orbs: orbPayout(orbs, boosted),
                        orbText: fmtOrbs(orbs, boosted)
                    });
                }
            }

            const pickerResult = CONFIG.AUTO_START
                ? {
                    selectedQuests: new Set(quests.map(q => q.id)),
                    autoEnroll: RUNTIME.autoEnroll,
                    autoClaim: RUNTIME.autoClaim,
                    playSound: RUNTIME.playSound,
                    randomDelay: RUNTIME.randomDelay
                }
                : await Logger.showQuestPicker(quests);
            if (!RUNTIME.running || gen !== runGeneration) return;

            RUNTIME.autoEnroll = pickerResult.autoEnroll;
            RUNTIME.autoClaim = pickerResult.autoClaim;
            RUNTIME.playSound = pickerResult.playSound;
            RUNTIME.randomDelay = pickerResult.randomDelay;

            if (pickerResult.selectedQuests.size === 0) {
                if (window.__orionCtl) window.__orionCtl.idle = true;
                window.orionLock = false;
                Logger.log('[System] No automatable quests selected.', 'info');
                Logger.showNotice({
                    title: 'Nothing selected',
                    message: 'No runnable quests were selected for this account. Open Discord Quests or click RESCAN to check again.',
                    tone: 'info',
                    showGoToQuests: true,
                    showRescan: true
                });
                return;
            }

            let loopCount = 1;
            let stopNotice = null;

            while (RUNTIME.running && gen === runGeneration) {
                try {
                    const currentUid = Mods.UserStore?.getCurrentUser?.()?.id ?? null;
                    if (sessionUserId && currentUid && currentUid !== sessionUserId) {
                        Logger.log('[System] Discord account switched! Stopping previous session.', 'warn');
                        stopNotice = {
                            title: 'Discord account changed',
                            message: 'You switched Discord accounts. Click RESCAN to load quests for the new account.',
                            tone: 'warn',
                            showGoToQuests: true,
                            showRescan: true
                        };
                        break;
                    }

                    Logger.log(`[Cycle] Starting loop #${loopCount}...`, 'info');

                    const suspendedUntil = questAccessSuspendedUntil();
                    if (suspendedUntil) {
                        const when = suspendedUntil.getTime() === 0 ? 'for now' : `until ${suspendedUntil.toLocaleString()}`;
                        Logger.log(`[System] Discord has suspended quest access on this account ${when}. Stopping.`, 'err');
                        stopNotice = {
                            title: 'Quest access suspended on this account',
                            message: `Discord has restricted quest access on this account ${when}. Orion stopped safely.`,
                            tone: 'err',
                            showRescan: false
                        };
                        break;
                    }

                    const blockedUntil = enrollmentBlockedUntil();
                    if (blockedUntil) {
                        Logger.log(`[System] Discord has blocked quest enrollment on this account until ${blockedUntil.toLocaleString()}. Stopping.`, 'err');
                        stopNotice = {
                            title: 'Quest enrollment blocked on this account',
                            message: `Discord blocked quest enrollment until ${blockedUntil.toLocaleString()}.`,
                            tone: 'err',
                            showRescan: false
                        };
                        break;
                    }

                    quests = getQuests();

                    const active = quests.filter(q =>
                        pickerResult.selectedQuests.has(q.id)
                        && !q.userStatus?.completedAt
                        && notExpired(q)
                        && q.id !== CONST.ID
                        && !Tasks.skipped.has(q.id)
                    );

                    if (!active.length) {
                        const summary = summarizeRun(Tasks.outcomes);
                        Logger.log(`[System] ${summary.line}`, summary.blocked || summary.failed ? 'warn' : 'success');
                        if (summary.playDone) Sound.play('done');

                        const hasOpenCards = () => [...Logger.tasks.values()].some(t => (t.claimable || t.failed || t.actionRequired === 'ENROLL') && !t.removing);
                        if (!hasOpenCards()) {
                            stopNotice = {
                                title: summary.failed || summary.blocked ? 'Run finished with notices' : 'All quests completed!',
                                message: summary.line,
                                tone: summary.failed || summary.blocked ? 'warn' : 'success',
                                showGoToQuests: true,
                                showRescan: true
                            };
                            break;
                        }

                        Logger.log('[System] Waiting on open cards (claim rewards, retry failed, or click STOP).', 'info');
                        if (window.__orionCtl) window.__orionCtl.idle = true;
                        await new Promise(resolve => {
                            const wake = () => {
                                clearInterval(pollStop);
                                Tasks._wakeOnRetry = null;
                                resolve();
                            };
                            Tasks._wakeOnRetry = wake;
                            const pollStop = setInterval(() => {
                                const curUid = Mods.UserStore?.getCurrentUser?.()?.id ?? null;
                                const acctChanged = !!(sessionUserId && curUid && curUid !== sessionUserId);
                                const enrolledNow = getQuests().some(q => {
                                    const t = Logger.tasks.get(q.id);
                                    return t?.actionRequired === 'ENROLL' && q.userStatus?.enrolledAt;
                                });
                                if (!RUNTIME.running || gen !== runGeneration || acctChanged || enrolledNow || !hasOpenCards()) wake();
                            }, 400);
                        });
                        if (window.__orionCtl) window.__orionCtl.idle = false;
                        if (!RUNTIME.running || gen !== runGeneration) break;
                        loopCount++;
                        continue;
                    }

                    const queues = { video: [], game: [] };

                    active.forEach(q => {
                        try {
                            const cfg = selectTaskConfig(q.config);
                            const questName = q.config?.messages?.questName ?? q.id;
                            const hasTaskConfig = !!cfg?.tasks && typeof cfg.tasks === 'object';
                            const typeData = hasTaskConfig ? Tasks.detectType(cfg, q.config?.application?.id) : null;
                            const blocker = questBlocker({
                                name: questName,
                                hasTaskConfig,
                                keys: hasTaskConfig ? taskKeys(cfg.tasks) : [],
                                typeData,
                                isDesktop: SYS.IS_DESKTOP
                            });
                            if (blocker) {
                                Logger.log(`[Quest] ${blocker} Skipping it for the rest of this run.`, 'warn');
                                Tasks.skipped.add(q.id);
                                recordOutcome(Tasks.outcomes, q.id, 'blocked');
                                return;
                            }

                            const { type, keyName, target, appId } = typeData;

                            const tInfo = {
                                id: q.id,
                                appId: appId ?? 0,
                                name: q.config?.messages?.questName ?? "Unknown Quest",
                                target,
                                type,
                                keyName
                            };

                            if (!q.userStatus?.enrolledAt && !RUNTIME.autoEnroll) {
                                Logger.updateTask(tInfo.id, {
                                    name: tInfo.name, type: tInfo.type, cur: 0, max: tInfo.target,
                                    status: "PENDING", actionRequired: 'ENROLL'
                                });
                                return;
                            }

                            if (Logger.tasks.has(q.id) && Logger.tasks.get(q.id).status === "RUNNING") return;

                            Logger.updateTask(tInfo.id, {
                                name: tInfo.name, type: tInfo.type, cur: 0, max: tInfo.target,
                                status: "QUEUE", actionRequired: null, reason: null
                            });

                            const taskFunc = async () => {
                                if (Tasks.isStopped(q.id) || gen !== runGeneration) return;
                                if (!q.userStatus?.enrolledAt) {
                                    Logger.log(`[Enroll] Accepting quest: ${tInfo.name}`, 'info');
                                    Logger.updateTask(tInfo.id, {
                                        name: tInfo.name, type: tInfo.type, cur: 0, max: tInfo.target,
                                        status: "QUEUE", actionRequired: null, reason: 'Enrolling...'
                                    });
                                    try {
                                        await Traffic.enqueue(`/quests/${q.id}/enroll`, {
                                            location: 11,
                                            is_targeted: false,
                                            metadata_sealed: null,
                                            traffic_metadata_sealed: sealedFor(q.id)
                                        }, msg => {
                                            if (!Tasks.isStopped(q.id) && gen === runGeneration) {
                                                Logger.updateTask(tInfo.id, {
                                                    name: tInfo.name, type: tInfo.type, cur: 0, max: tInfo.target,
                                                    status: "QUEUE", actionRequired: null, reason: msg
                                                });
                                            }
                                        });
                                        await sleep(RUNTIME.runAll ? rnd(120, 300) : rnd(800, 1500));
                                    } catch (e) {
                                        if (Tasks.isStopped(q.id) || gen !== runGeneration) return;
                                        if (e?.body?.captcha_key || e?.body?.captcha_sitekey) {
                                            Logger.log(`[Enroll] Captcha required to accept "${tInfo.name}". Click GO TO QUESTS and accept it manually.`, 'warn');
                                            Logger.updateTask(tInfo.id, {
                                                name: tInfo.name, type: tInfo.type, cur: 0, max: tInfo.target,
                                                status: "PENDING", actionRequired: 'ENROLL', reason: 'Accept manually (captcha)'
                                            });
                                            return;
                                        }
                                        const err = ErrorHandler.classify(e);
                                        const detail = `Enrollment failed (HTTP ${err.status ?? '?'}${e?.body?.message ? ': ' + e.body.message : ''})`;
                                        if (ErrorHandler.isSkippableQuest(e)) {
                                            Tasks.skipped.add(q.id);
                                            Logger.log(`[Enroll] ${tInfo.name} unavailable (${err.status}). Skipping.`, 'warn');
                                        } else {
                                            Logger.log(`[Enroll] Failed for ${tInfo.name}: ${err.message}`, 'err');
                                        }
                                        return Tasks.failTask(q, tInfo, detail);
                                    }
                                }
                                if (Tasks.isStopped(q.id) || gen !== runGeneration) return;

                                if (type === "WATCH_VIDEO") return Tasks.VIDEO(q, tInfo, q.userStatus);
                                if (type === "ACHIEVEMENT") return Tasks.ACHIEVEMENT(q, tInfo);
                                const runner = type === "STREAM" ? Tasks.STREAM : (type === "ACTIVITY" ? Tasks.ACTIVITY : Tasks.GAME);
                                return runner(q, tInfo, q.userStatus);
                            };

                            if (type === "WATCH_VIDEO") queues.video.push(taskFunc);
                            else queues.game.push(taskFunc);
                        } catch (e) {
                            Logger.log(`[Quest] Error processing ${q.id}: ${e.message}`, 'err');
                        }
                    });

                    const totalTasks = queues.video.length + queues.game.length;

                    if (totalTasks > 0) {
                        const gameLimit = RUNTIME.runAll ? (CONFIG.CONCURRENT_GAMES || Infinity) : 1;
                        const videoLimit = RUNTIME.runAll ? (CONFIG.CONCURRENT_VIDEOS || Infinity) : 2;
                        Logger.log(`[Cycle] Processing ${RUNTIME.runAll ? 'ALL in parallel' : 'safe queue'}: ${queues.video.length} video(s), ${queues.game.length} game/activity task(s).`, 'info');
                        const pGames = runConcurrent(queues.game, gameLimit);
                        const pVideos = runConcurrent(queues.video, videoLimit);
                        await Promise.all([pGames, pVideos]);
                    } else {
                        const hasOpenCards = [...Logger.tasks.values()].some(t => (t.claimable || t.failed || t.actionRequired === 'ENROLL') && !t.removing);
                        if (!active.length && !hasOpenCards) { Logger.log('[System] All available quests are completed!', 'success'); break; }
                        await sleep(rnd(3500, 5000));
                    }

                    if (!RUNTIME.running || gen !== runGeneration) break;

                    if (RUNTIME.randomDelay) {
                        const delayMs = rnd(60000, 1800000);
                        Logger.log(`[Cycle] Loop #${loopCount} complete. Random delay: ${Math.round(delayMs / 60000)}m before rescan.`, 'info');
                        await sleep(delayMs);
                    } else {
                        Logger.log(`[Cycle] Loop #${loopCount} complete. Waiting before rescan...`, 'info');
                        await sleep(rnd(2000, 3500));
                    }
                    loopCount++;

                } catch (error) {
                    Logger.log(`[Cycle] Error in loop #${loopCount}: ${error?.message ?? error}`, 'err');
                    console.error(error);
                    await sleep(3000);
                    loopCount++;
                }
            }

            if (gen !== runGeneration) return;

            // Clean up any active patches/cleanups when loop exits, keep UI open with summary/RESCAN
            for (const cleanupFn of RUNTIME.cleanups) {
                try { cleanupFn(); } catch (_) { }
            }
            RUNTIME.cleanups.clear();
            Traffic.clearOnStop();
            Patcher.clean();

            if (window.__orionCtl) window.__orionCtl.idle = true;
            window.orionLock = false;

            if (stopNotice) {
                Logger.showNotice(stopNotice);
            } else if (RUNTIME.running) {
                const summary = summarizeRun(Tasks.outcomes);
                Logger.showNotice({
                    title: 'Run Complete',
                    message: summary.line,
                    tone: summary.failed || summary.blocked ? 'warn' : 'success',
                    showGoToQuests: true,
                    showRescan: true
                });
            }
        };

        Tasks._rescan = () => {
            const gen = ++runGeneration;
            for (const cleanupFn of RUNTIME.cleanups) {
                try { cleanupFn(); } catch (_) { }
            }
            RUNTIME.cleanups.clear();
            Traffic.clearOnStop();
            Patcher.clean();
            runCycleSession(gen).catch(e => {
                Logger.log(`[System] Rescan error: ${e?.message ?? e}`, 'err');
                if (window.__orionCtl) window.__orionCtl.idle = true;
                window.orionLock = false;
            });
        };

        await runCycleSession(++runGeneration);
    }

    main().catch(e => {
        const msg = e?.message ?? e?.toString?.() ?? "Unknown fatal error";
        console.error('[Orion Fatal]', e);
        try { Logger.log(`[System] FATAL: ${msg}`, 'err'); } catch (_) { }
        Logger.shutdown();

        // Failsafe: release lock unconditionally so user can retry without reloading tab
        setTimeout(() => { window.orionLock = false; }, 1500);
    });
})();
