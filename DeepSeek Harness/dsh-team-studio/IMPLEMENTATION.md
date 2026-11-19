# Team studio next — implementation contract

User authorized full implementation and delegated remaining reversible design choices. Existing MVP must stay usable until next generation is validated. This is the coding contract shared by workers, not another user approval request.

## Approved working plan takes precedence

The [revised working plan](<plan-team-studio-agentteams-2026-11-12.md>) overrides historical handoff ordering. R1: team stage waits for attempt/input-bound user-only decide after staging. R2: first connected backend supports analysis with scoped read/glob/grep; project-edit/trusted-exec stay explicitly legacy. R3: UI Э4а on existing data runs in parallel with Э1–Э2 after baseline Э0, but working-GUI publication needs separate user approval. R4: compiled fork JS is an internal library in this package with a safe entry and NO private node_modules/second SDK cohort. R5: registry supports multiple scopes, product admission limit is one active managed execution and rejects a second rather than silently queueing. Host restart recovery is deferred: recovery_required plus a new attempt/approval or cancellation, not automatic authority restoration.

## Э4б implemented and isolated-GUI qualified — 13 November 2026

The user approved continuing after the E3 comparison. The client now has a dedicated task board with server-bound move targets/CAS, internal HTML drag/drop and a native keyboard-select alternative, no optimistic move before ACK, readable conflict reload feedback, compact published-team/stage/attention summaries, and separate Start/Accept controls. Inspection focuses the details even for the same run; return navigation resolves the current card after a column remount. Editing warns that saving returns the item to Backlog.

The team editor exposes explicit maxTotalTokens separately from output maxTokens, without inserting a default. Native waiting team stages show the exact coordinator/roster/routes/effort/tools/tasks/dependencies and budgets. Confirmation resets on any review identity/body/budget change, including A→B→A; stale handlers cannot submit earlier review. Public native decide requires planHash/planRevision and revalidates them under the engine lock and persistence callback. Server catalog/status actions are read-only projections, not grants; pause/stop now carry revision CAS. Quarantine envelopes never render as a run or trigger artifact reads/control buttons.

Verification:421/421 full tests and reproducible137117-byte IIFE SHA256 `4d3e9931a255a6b9672d131f96d4cc175ccd8e3d5559d5b4c3e88b3dc2c66e05`. [Actual native GUI report](<studio-backend-lab/round7/e4b-report.md>):28/28 primary checks,33/33 with Stop supplement,0 JS exceptions. Real GUI quota save/publish, card creation, move/CAS/keyboard, native user approval, coordinator+three workers reading a file, result Review/artifact, legacy/Flow navigation, focus return and quarantine view passed. Stop-before-approval cancelled a second run with no additional models/admission/workers. Main inspected drag targets, inline plan confirmation and cancelled-run screenshots.

Boundaries: drag event handlers were exercised on real DOM via HTML DataTransfer, not physical OS pointer dragging; keyboard and buttons use actual CDP input. needsNewReview A→B→A is a clearly labelled response-transport fixture, not a Store authority mutation. Quarantine is a trusted lab fence; E3 separately qualifies real ACK-loss. No mobile test, paid provider, user acceptance or working-profile publication. Only trailing source whitespace and documentation changed after the final GUI copy; the rebuilt browser artifact is byte-identical. Separate explicit Э5 approval is still required.

### User-reported physical drag defect — corrected

The first real user found that grabbing the card headline/body did not drag it. Actual trusted CDP mouse input reproduced headline/body failure while the small handle worked; the earlier synthetic DOM qualification was insufficient for that expectation. The article is now draggable when server move metadata permits, with interactive-origin exclusion for buttons/inputs/selects/links/contenteditable and the existing handle/menu preserved. Internal drag binding, revision checks and server move targets are unchanged.

[Physical regression evidence](<studio-backend-lab/round9/drag-findings.md>): real mouse press/move initiates browser drag interception; drop uses only the browser-produced payload, never fabricated DataTransfer. Independent headline/body/handle moves each pass after real Store CAS reset; edit/select origins do not move or start work. Full suite422/422; compiled artifact SHA256 `030a066f5aa4f5fd380585e6b448e95bba8bdf1af40c8e66c84441d4a9b05054`. No real models were invoked in this regression. Broader usability findings are recorded separately and are not claimed implemented by this narrow fix.

## Э3 qualification and comparison — server path, not working GUI publication

NativeTeamDriver now routes pinned analysis team stages through the internal AgentTeams library, while old unpinned snapshots and non-analysis teams retain legacy execution. Real Store admission records pending/consumed evidence only for an exact user-decided team waiting_input plan. R5 admits one native root family and one live team scope; no hidden queue. R6 adds optional published maxTotalTokens without changing old snapshot defaults or per-response maxTokens: new native admissions require the explicit quota.

Owned actor preparation follows actual SDK publication/assembly ordering: closed bootstrap before root publication, identity verification then audit; child tool schemas register synchronously before native tool assembly while execution stays closed until ticket ACK and audit. Static managed titles prevent unreviewed auxiliary title generation. Per-request sampling caps and actual request route fences apply on fresh/cold actors. Shared usage includes input/cache/output, messages and concurrency; unknown usage is not zero and reported totals are not a prepaid monetary guarantee. Protected canonical backend state/source roots cannot be read through project tools.

[Positive actual SDK proof](<studio-backend-lab/round6/e3-native-service-final-statusfix-0045/result.json>): real card→team wait→user decision→three roles read/search the project and exchange evidence→result/artifact→Review, no auto-accept;40 provider entries,3 accepted dispatch events,0unknown. [Stop/accepted-ACK proof](<studio-backend-lab/round6/e3-native-negative-stop-accepted-ack-0105/result.json>) records one real accepted activation after stop with zero model calls/replay and released ownership. [Admission-ACK loss with final resource cleanup](<studio-backend-lab/round6/e3-native-negative-ack-loss-resource-cleanup/result.json>) preserves the consumed durable grant and Store quarantine, starts no models/workers, and closes in-memory budget/actor ownership without fake terminal writes. Same-domain reconstruction cannot clear quarantine; fresh authoritative provider reopen requires actor drain and reconciliation.

[Actual legacy coexistence/comparison](<studio-backend-lab/round6/e3-comparison-report.md>) reached Review in both implementations and proves live legacy work during a managed scope. Same scripted analysis result42: old32 provider entries (31business+1title), new34;20 tool calls and7 successful peer sends each,0unknown. Old2.161s/new6.993s in this single protocol scenario: no speed/cost/model-quality advantage is claimed. The comparison predates the isolated quarantine-cleanup change; its fingerprint is retained, and that fault path was separately requalified. No paid providers, production install or working-GUI changes occurred.

Before Э4б the user decides whether to continue based on this report. The client still needs team-plan approval, explicit total-token editor, quarantine UI and usable card drag/drop; server qualification is not evidence those UX features already work. Upstream update policy remains an explicit user decision; do not pull automatically.

## Э4а complete — source and isolated native GUI, not working-profile publication

The existing-data client now uses the pure projections and one shared board/chat Details console with Overview/Tasks/Messages/Artifacts/History, existing user decision/command attention and readonly server-published version selection distinct from draft revision. Missing hashes remain explicitly unavailable; native delivery is not represented as recipient read evidence. Existing ownership, CAS/attempt/input bindings and controls remain unchanged.

Build uses own pinned dev-only rolldown1.1.5: `node build-client.mjs` produces the self-contained classic script exported as `./lib/client-next.js`; `prepack` rebuilds it. No SDK or React copy is bundled; React stays the native loader factory's scoped require. A raw source ESM import genuinely failed the native clientModules route before this fix. Generated artifact is LF-pinned for reproducible Windows checkouts.

Full Studio suite214/214 (original200 retained), reproducible build and actual native0.2.2-rc.1 web/Edge qualification passed: five board and five chat tabs, published version switching, lazy artifact content, unique ARIA identities, zero model-adapter requests and zero browser JS errors. Navigation does not mutate run revision/status or command count. [Detailed report](<studio-backend-lab/round3/e4a-summary.md>) and [native evidence](<studio-backend-lab/round3/e4a-native-final/result.json>) retain earlier ESM/overlay/fixture failures. Main reviewed board overview and chat tasks screenshots. No dangerous user actions clicked, no mobile/dark-theme matrix, no working GUI/profile install/reload/publication. Separate human yes still required for publication. Earlier milestones below are historical, not current client wiring status.

## Э1 complete — shared backend foundation

The fork shared runtime now owns one core and per-team/root/actor authority registry; delivery checks use one final pipeline across cache-busted guard modules and Cordis owner HMR, preserving the actual caller context. Accepted native effects settle after revoke without reopening permission; unknown outcomes/journal failures fence and never replay. Strict build and265/265 fork tests pass. Three fresh actual0.2.2-rc.1 runs prove concurrent/sequential scopes, unaffected unrelated native actors, pending-check HMR and accepted activation ACK→revoke→settlement. [Summary with matching compiled fingerprints](<studio-backend-lab/round3/e1-summary.json>). This is not same-ID cold rebind, real StudioStore admission or useful analysis reads: those remain Э2/Э3, before new-backend UI/production. Full controller/core-module replacement and mailbox-specific native ACK race are not claimed.

## Э2 complete — live-scope native dispatch/rebind

The fork now has private one-use dispatch correlation before native calls, exact SDK ACK/current-object confirmation and closed readiness until both confirmation and audit finish. No-ticket descriptor/parent/name copies cannot acquire Host binding, and saved-persona/native route drift is denied. A genuinely new Agent object on the same native session is supported only inside the current live scope and a matching private ticket; restart authority restoration remains forbidden.

Strict build/296fork tests and fresh actual0.2.2-rc.1 native two-task same-session cold rebind + three-role peer42 passed; accepted native activation ACK after revoke still records its real outcome without opening readiness. All30compiled fingerprints match. [Э2 evidence summary](<studio-backend-lab/round4/e2-summary.json>). Real StudioStore pending/consumed admission, useful scoped analysis reads, shared usage budgets and actual-request enforcement remain Э3; no new-backend GUI or production activation is implied.

## AgentTeams integration accepted — 2026-11-12

The user approved retaining/improving this UI and upper control plane on NanmiCoder AgentTeams execution. Current integration goal is active; do not resume low-level duplication or silently migrate old runs. The independent tracked fork is `../dsh-agent-teams-backend` (base369c278, branchstudio-backend-v1); its [backend contract](<dsh-agent-teams-backend/STUDIO-BACKEND.md>) is the current integration/safety contract. The ownership map below describes the previous implementation, not active worker assignments.

Foundation milestone: private unmounted AgentTeams core plus opaque two-phase authority kernel, strict TS compile and134backend/conformance tests;200Studio tests including new pure presentation projections and red→green runId messaging contract regression. Native0.2.2-rc.1 proves core construction/staging mounts no global business tools and starts no sessions/model calls. This is NOT integrated admission/execution or a complete safety fix. The upstream standalone default entry is still unsafe for our human-only policy and must not be installed as the Studio backend.

New [studio-view-model.js](<dsh-team-studio/studio-view-model.js>) is pure, bounded display code and shipped in the manifest, but is not wired into the client yet. Keep exact published-vs-draft identity, nested inner tasks, explicit user actions, evidence-aware messages and no invented progress/permissions. Existing installed GUI/profile has not been reloaded for this milestone. Next: protected-state Host controller + native lifecycle/binding fences and durable admission, then service and UI integration with a fixed readonly DAG before writes/dynamic repair.

### Native controller milestone (isolated, not production)

The fork now has an actual fixed-work-plan controller and native scheduler/readiness/delivery fences. [Final native proof](<studio-backend-lab/reports/controller-native42-final/result.json>) uses the real0.2.2-rc.1 SDK: stage0requests, exact one-use journalled admission, one native worker output42, scoped4 only, audit before its first request, then revoke/halt. A real SDK global-vs-scoped restriction failure was reproduced and fixed with global allow[] plus monotonic scoped4 guards, not by exposing unsafe globals. [Latest summary](<studio-backend-lab/round2/summary.json>):214fork testsPASS, all29compiled JS fingerprints match the native-tested tree; earlier Windows fixture cleanup-only ENOTEMPTY retained and test cleanup given bounded retries (not business retries).

NEXT is a shared-core/authority registry and real Store/owned-actor integration. Do NOT instantiate the prototype independently for each WorkItem on a shared ctx: competing setup hooks/nested async delivery wrappers, same-session new Agent cold binding and HMR remain unqualified. Need a single backend owner, final fences after every awaited predicate across owners, root route/prompt enforcement and shared budgets, protected canonical roots, persisted pending/consumed admission plus existing native session/effect/delivery receipts. Current controller metadata deliberately says productionQualified=false; no production entry, installation, GUI wiring, dynamic repair or project/process tools were enabled.

## Ownership

- definitions.js, store.js, test/store-next.test.js: model/store worker.
- engine.js, test/engine-next.test.js: workflow-engine worker.
- Main: driver/Host integration, source client, artifact/OpenSpec adapter, installation, migration, integration/security tests.
- Do not edit another owner's files without messaging. New code goes in this directory; no profile edits.

## Common JSON contracts

Identifiers are nonempty ASCII letters/digits/_/- only. `draftId-rN` revision IDs. No colon in physical keys.

Team payload backward-compatible with core.js:
`{name, coordinator:{name:'lead',provider,model,reasoningEffort?,prompt,tools:[]}, roles:[same], limits:{maxSteps,timeoutSeconds,maxMessages,maxParallel?,maxAttempts?,maxTokens?}, policy?:{mode:'analysis'|'project-edit'|'trusted-exec'}}`.
Known role tools: read/glob/grep/write/edit/pwsh. analysis disallows write/edit/pwsh; project-edit disallows pwsh; trusted-exec is visibly NON-sandboxed and must be user-published. Upper global/project policy still applies. Never silently coerce unknown tools into permissions.

Workflow payload: `{name,description?,nodes:[{id,type,label,x,y,config:{}}],edges:[{id,source,target,when?:'always'|'pass'|'fail'}]}`.
Node types `start,role,team,artifact,condition,parallel,join,approval,subflow,end`.
Role config `{role:'analyst',prompt:'...',maxAttempts?:1..5}`.
Team config `{teamRevisionId?:string,prompt:string}`. Missing revision uses run team.
Artifact config `{artifactType:'spec'|'design'|'report'|'result',title,content?:string,openspec?:boolean}`.
Condition config `{sourceNodeId:string,field?:string,operator:'equals'|'contains'|'truthy',value?:JSON}`; allowlist field paths only, never eval.
Approval config `{prompt:string}`. Decision is user-only and bound to current node attempt/input hash.
Subflow config `{workflowRevisionId:string}`. Bounded depth and inherited admission limits.
Other config optional; end produces consolidated output. Graph MUST be DAG; retries are bounded node properties, not free cycles. Explicit branch outcomes pass/fail with inactive paths skipped; join cannot deadlock on inactive branches. Multiple selected outgoing edges enable parallelism up to run admission.

WorkItem payload `{title,description,criteria,cwd,teamRevisionId,workflowRevisionId?,originSessionId?,context:{text,files:[]},priority?:0..9}`. Runtime records add id,revision,status(backlog/ready/running/review/done/blocked),activeRunId,history,createdAt,updatedAt. Board move NEVER launches or cancels.

Artifact payload `{id,revision,runId,nodeId,attemptId,type,title,content,contentHash,inputHash,author,createdAt,accepted:false,uri?}`; immutable. Keep content bounded (<=100KB). No implicit project file write. OpenSpec project export must be explicit permissioned action.

Run record: `{id,revision,itemId,status:'queued'|'running'|'waiting_input'|'pausing'|'paused'|'stopping'|'succeeded'|'failed'|'cancelled'|'recovery_required',createdAt,updatedAt,inputHash,snapshot:{team,workflow,item},nodes:{[id]:{status:'pending'|'running'|'waiting_input'|'succeeded'|'failed'|'skipped'|'cancelled',attempt:number,attemptId?,inputHash?,output?,error?,decision?}},result?,error?,events:[]}`. Pure JSON, no handles/controllers stored. Engine records runtime objects separately. Optional `executionSessions` is an append-only bounded array (2048) of `{sessionId,rootSessionId,nodeId,attemptId,inputHash,member,role,provider,model,reasoningEffort?,boundAt}`. Native binding must commit before any model followup; persistence failure aborts provisioning. Rebinding the same session/identity after cold resume preserves the first `boundAt`; identity changes or stale attempts are denied. This identifies native session logs, not execution success or effect receipts; legacy missing identities are not guessed.

## Store API (model worker)

Export `StudioStore(domain)` with table(name), list(name), get(name,id), serialized(fn) (whole operations), and:
- saveTeam({id?,expectedRevision,team}) -> draft `{id,revision,team,updatedAt}` in teamDrafts.
- publishTeam({id,expectedRevision}, normalizedTeam?) -> immutable `{id,draftId,revision,team,publishedAt}` in teamRevisions; actor authority belongs to Host layer.
- saveWorkflow({id?,expectedRevision,workflow}) -> workflow draft; publishWorkflow({id,expectedRevision}) -> snapshot.
- saveItem({id?,expectedRevision,item}) -> WorkItem CAS, cannot reassign a live run by ordinary save.
- moveItem({id,expectedRevision,status}) -> manual board status (cannot forge done/running; acceptance/start special methods).
- admitRun({itemId,expectedRevision,idempotencyKey?,snapshot,inputHash}) -> atomic one active run per item AND per nonempty originSessionId; persist run and item link with recovery of partial admission (single journal/global transaction or equivalent). Return same run for same key.
- updateRun(id,expectedRevision,changeFn) -> CAS persisted record. No direct side-effectful changeFn.
- finishRun(runId,status,result?,error?) -> clear item.activeRunId if exact owner; succeeded->review, failed/cancelled->blocked; never auto done.
- acceptItem({id,expectedRevision,runId}) -> done only for current matching successful evidence.
- putArtifact(payload) -> computes safe id/hash if omitted, immutable.
- getArtifact(id), listArtifacts(runId).

Export domainSpec with Zod validation for all tables. Prefer one coherent global aggregate for atomic item/run admission if backend per-record cannot transaction; tables may be facade over global state. Existing domain not destructively migrated. Max sizes and safe keys; reject malformed stored policies rather than default-grant.

## Engine API (engine worker)

Export `WorkflowEngine({store,executeNode,maxParallel=3,onChange?})`.
`executeNode({run,node,attemptId,inputHash,inputs,signal}) -> Promise<{output:any,artifacts?:array}>`; engine only calls this for role/team/artifact/subflow. Host provides driver/adapters. start/parallel/join/condition/end evaluated engine-side. Engine may call store.putArtifact for provided artifacts.
- `start(runId)` schedules asynchronously, returns current persisted run; never waits inside state lock for LLM.
- `get(runId)` current persisted snapshot.
- `pause(runId)`, `resume(runId)`, `stop(runId)` async; fences before awaiting, no old attempt can commit new state. Pause may abort agent and safely restart INTERRUPTED read-only attempt on resume (new attempt identity); external uncertain effects -> recovery_required, not blind retry.
- `decide({runId,nodeId,attemptId,inputHash,approved,content?})` engine validates bound identity (Host user-only); no model approves itself.
- `recover()` marks nonterminal persisted work recovery_required, does not auto replay effects.
- `close()` fences/disposes only owned executions and awaits them.

Managed Agent effect journal: optional run.effectReceipts (<=256) stores immutable `{id,nodeId,attemptId,inputHash,actorSessionId,member,kind:'file'|'process',target,requestHash,at}` and `status:pending|completed|unknown` plus settlement metadata. Native actor binding is mandatory; no fake workflow Agent IDs. Await pending after path/approval/CAS preparation, then recheck signal/closed/final synchronous guard immediately before I/O; await settlement before returning. Existing pending may settle after pause/unload while run nonterminal, but new stale intents cannot be appended. Provider-return evidence includes hashes/operation/bytes or exitCode/output hashes, not raw document/script/output. Nonzero exit is completed invocation, NOT successful verification. Ack failure after I/O leaves pending and aborts stage uncertain, never rewrites or resends; manager.close drains tracked effect operations and processes. This slice does NOT include the independent OpenSpec/manual-export path; retain its final scope/source guards until a trusted workflow/user binding journal is connected.

Native peer delivery journal: optional run.deliveryReceipts (<=256) stores immutable `{id,nodeId,attemptId,inputHash,senderSessionId,from,target,kind,content,contentHash,at}` plus `status:pending|accepted|unknown` and optional settlement metadata. Persist pending BEFORE native call; only one pending-to-settled update, no deletion/reordering/identity rewrite. Accepted requires native messageId; unknown means call/ack outcome is not confirmed, not proof of non-delivery. Pending after interruption is also unconfirmed. Storage failure after native acceptance must NOT fall into native-send error handling or cause resend. Such uncertainty takes priority over read-only cancellation and requires reconciliation. Track complete send/audit work until drained. Status reads the durable journal when present, with legacy fallback only for absent field; transport acceptance != recipient acknowledgement. Direct user followup to lead remains in native log, while relay from lead to worker uses this journal.

Global + per-run admission bounded. Retries per node, cancellation not retried. No timers polling models. Wait states event-driven; optional bounded runtime timer. Error explicitly persisted; failures drain/cancel siblings and parent doesn't claim success. Technical success != WorkItem acceptance.

## Host/Client operations (main)

Authenticated existing /team-studio/api JSON `{action,input}` -> `{ok,value|error}`.
Action names to target: catalog,save_draft,publish,save_workflow,publish_workflow,validate_workflow,save_item,move_item,start_item,run_status,pause_run,resume_run,stop_run,decide,accept_item,artifacts,artifact_get,export_openspec,assistant_start,assistant_status,assistant_apply,send_run_message,legacy_status.
Publishing/approval/acceptance/rights grants and assistant_apply user-only. Agent tool can draft, inspect, start published scope-limited tasks but cannot grant authority.
Catalog `{version,teams,teamRevisions,workflows,workflowRevisions,items,runs,models,limitations}`. Also compatibility aliases drafts/revisions if needed. Model metadata includes reasoning efforts.

UI is installed module-loader client (React from require('react')), same main/sidebar id team-studio. Composer dock uses live props sessionId/useInput/inputActions. No fake browser/HTML preview. Locale registration ALWAYS owned by ctx.effect. Theme tokens only, native controls styled consistently. Node canvas SVG/HTML, drag nodes/connect controls, inspector, validation and published snapshots; no arbitrary code evaluator.

## Defaults chosen

Single-owner/local Host first; future remote adapter. Independent role profiles resolved into team snapshot. Bounded 8 roles/8 executions, default total 3 active execution slots. Defaults customizable; published roles and tools are actual user-granted policy. Project editing separate from trusted process execution. UI never implies a real OS sandbox when absent. OpenSpec is file/artifact adapter, not task scheduler. No automatic git push/deploy. Tasks started from chat link the originating session, context selection explicit; do not silently replace resident chat Agent.
