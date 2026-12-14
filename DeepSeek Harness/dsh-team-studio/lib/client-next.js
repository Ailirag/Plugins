(function() {
	//#region studio-view-model.js
	/**
	* Deterministic presentation seam; never schedules, grants authority or mutates input.
	* DTO v1 authority-bearing projections require {apiVersion:1, backend:{supported:true}}.
	* Action DTO: {id,type,available:true,userOnly:true,attemptId?,inputHash?,
	* planRevision?,planHash?,automatic?,summary?}. Bindings are compared, never minted.
	* Stage DTO: {runId,nodeId|id,attemptId?,inputHash?,status?,current?}.
	* Prefer explicit current:true; absent flags, the last listed attempt owns history.
	* Execution DTO: {id,runId,nodeId,attemptId?,tasks:[{id,attemptId?,status?,
	* dependencyIds?:string[],parentTaskId?:string}]}.
	* Legacy run {id,snapshot:{workflow:{nodes:[]}},nodes:{}} is accepted by tree only.
	* Limits are display bounds, not execution policy. Truncation is always reported.
	*/
	const LIMIT = 256;
	const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
	const text$1 = (value) => typeof value === "string" ? value.slice(0, 2e3) : typeof value === "number" ? String(value) : "";
	const rows = (value, warnings, label) => {
		if (!Array.isArray(value)) {
			if (value != null) warnings.push(`invalid_${label}`);
			return [];
		}
		if (value.length > LIMIT) warnings.push(`truncated_${label}`);
		const bounded = value.slice(0, LIMIT);
		if (bounded.some((item) => !record(item))) warnings.push(`invalid_${label}_row`);
		return bounded.filter(record);
	};
	const key = (...parts) => JSON.stringify(parts.map(text$1));
	const ref = (value) => ({
		id: text$1(value?.id),
		revision: value?.revision ?? null,
		hash: text$1(value?.contentHash ?? value?.hash)
	});
	/** Draft and published records are independent, including when derived from one definition. */
	function buildDefinitionView(draft, published) {
		const warnings = [];
		if (draft != null && !record(draft)) warnings.push("invalid_draft");
		if (published != null && !record(published)) warnings.push("invalid_published");
		const describe = (value, kind) => record(value) ? {
			...ref(value),
			name: text$1(value.team?.name ?? value.workflow?.name ?? value.name),
			label: `${kind === "draft" ? "Draft r" : "Published v"}${text$1(value.revision) || "?"}`,
			immutable: kind === "published"
		} : null;
		if (record(published) && !text$1(published.contentHash ?? published.hash)) warnings.push("published_hash_unavailable");
		return {
			draft: describe(draft, "draft"),
			published: describe(published, "published"),
			warnings
		};
	}
	/** Flat task rows nested under owning stage; invalid links remain visible as warnings. */
	function buildStageTaskTree(stages, executions = []) {
		const warnings = [];
		const legacy = record(stages) ? stages : null;
		const stageRows = legacy ? rows(legacy.snapshot?.workflow?.nodes, warnings, "stages").map((node) => ({
			...node,
			nodeId: node.id,
			runId: legacy.id,
			...legacy.nodes?.[node.id] ?? {}
		})) : rows(stages, warnings, "stages");
		const binding = (stage) => key(stage.runId, stage.nodeId ?? stage.id, stage.attemptId);
		const macro = (stage) => key(stage.runId, stage.nodeId ?? stage.id);
		const result = stageRows.map((stage, index) => {
			const peers = stageRows.filter((other) => macro(other) === macro(stage));
			const duplicate = stageRows.filter((other) => binding(other) === binding(stage)).length > 1;
			const current = peers.find((other) => other.current === true) ?? peers.filter((other) => other.current !== false).at(-1);
			if (duplicate) warnings.push(`duplicate_stage_binding:${binding(stage)}`);
			return {
				id: duplicate ? key(binding(stage), "duplicate", index) : binding(stage),
				bindingId: binding(stage),
				runId: text$1(stage.runId),
				nodeId: text$1(stage.nodeId ?? stage.id),
				attemptId: text$1(stage.attemptId),
				current: stage === current,
				invalid: duplicate,
				warnings: duplicate ? ["duplicate_stage_binding"] : [],
				label: text$1(stage.label ?? stage.nodeId ?? stage.id),
				status: text$1(stage.status) || "unknown",
				executions: []
			};
		});
		const orphans = [];
		for (const execution of rows(executions, warnings, "executions")) {
			const candidates = result.filter((stage) => stage.runId === text$1(execution.runId) && stage.nodeId === text$1(execution.nodeId));
			const owner = candidates.find((stage) => stage.attemptId === text$1(execution.attemptId)) ?? candidates.find((stage) => stage.current) ?? candidates.at(-1);
			const stale = !owner || !owner.current || owner.invalid || owner.attemptId !== text$1(execution.attemptId);
			const executionId = key(execution.runId, execution.nodeId, execution.attemptId, execution.id);
			const localWarnings = [];
			const tasks = rows(execution.tasks, localWarnings, "tasks");
			const byId = /* @__PURE__ */ new Map();
			for (const task of tasks) {
				const id = text$1(task.id);
				if (!id) localWarnings.push("missing_task_id");
				if (byId.has(id)) localWarnings.push(`duplicate_task_id:${id}`);
				else byId.set(id, task);
			}
			const dependencyWarnings = /* @__PURE__ */ new Map();
			const links = (task) => {
				const errors = [];
				if (task.dependencyIds !== void 0 && !Array.isArray(task.dependencyIds)) errors.push("invalid_dependencies");
				if (Array.isArray(task.dependencyIds) && task.dependencyIds.slice(0, LIMIT).some((dep) => typeof dep !== "string" || !dep)) errors.push("invalid_dependency_row");
				if (task.dependencyIds?.length > LIMIT) errors.push("truncated_dependencies");
				dependencyWarnings.set(task, errors);
				localWarnings.push(...errors);
				const dependencies = Array.isArray(task.dependencyIds) ? task.dependencyIds.slice(0, LIMIT).map(text$1) : [];
				if (task.parentTaskId) dependencies.push(text$1(task.parentTaskId));
				return dependencies;
			};
			const edges = new Map(tasks.map((task) => [text$1(task.id), links(task)]));
			const cyclic = /* @__PURE__ */ new Set();
			const finished = /* @__PURE__ */ new Set();
			const visit = (id, path) => {
				const at = path.indexOf(id);
				if (at >= 0) {
					path.slice(at).forEach((item) => cyclic.add(item));
					return;
				}
				if (finished.has(id) || !byId.has(id)) return;
				for (const dep of edges.get(id) ?? []) visit(dep, [...path, id]);
				finished.add(id);
			};
			for (const id of byId.keys()) visit(id, []);
			const children = tasks.map((task, index) => {
				const id = text$1(task.id);
				const missing = (edges.get(id) ?? []).filter((dep) => !byId.has(dep));
				const invalid = !id || cyclic.has(id) || missing.length > 0 || (dependencyWarnings.get(task)?.length ?? 0) > 0 || tasks.some((other, i) => i !== index && text$1(other.id) === id);
				return {
					id: key(execution.runId, execution.nodeId, execution.attemptId, execution.id, id, task.attemptId, tasks.filter((other) => text$1(other.id) === id).length > 1 ? index : ""),
					taskId: id,
					attemptId: text$1(task.attemptId),
					status: text$1(task.status) || "unknown",
					memberId: text$1(task.memberId),
					kind: text$1(task.kind),
					stale,
					invalid,
					parentTaskId: text$1(task.parentTaskId),
					dependencyIds: Array.isArray(task.dependencyIds) ? task.dependencyIds.slice(0, LIMIT).map(text$1) : [],
					warnings: [
						...dependencyWarnings.get(task) ?? [],
						...cyclic.has(id) ? ["dependency_cycle"] : [],
						...missing.map((dep) => `missing_dependency:${dep}`)
					]
				};
			});
			const projected = {
				id: executionId,
				executionId: text$1(execution.id),
				stale,
				tasks: children,
				warnings: localWarnings
			};
			if (owner) owner.executions.push(projected);
			else {
				orphans.push(projected);
				warnings.push(`orphan_execution:${text$1(execution.id)}`);
			}
		}
		return {
			stages: result,
			orphans,
			warnings
		};
	}
	/** Native receipts require explicit provenance; legacy accepted means transport only. */
	function buildMessageView(message, capabilities = {}) {
		const value = record(message) ? message : {};
		const warnings = [];
		const native = value.evidenceSource === "native" && capabilities.nativeReceipts === true;
		let delivery = [
			"accepted",
			"pending",
			"unknown",
			"failed"
		].includes(value.status) ? value.status : "unknown";
		const timestamp = (at) => typeof at === "number" && Number.isFinite(at) && at >= 0;
		if (native && timestamp(value.readAt) && capabilities.readReceipts === true) delivery = "read";
		else if (native && timestamp(value.deliveredAt) && capabilities.deliveryReceipts === true) delivery = "delivered";
		else if (value.readAt != null || value.deliveredAt != null) warnings.push("unverified_native_receipt");
		if (typeof value.content === "string" && value.content.length > 2e3) warnings.push("truncated_content");
		return {
			id: text$1(value.id),
			from: text$1(value.from),
			target: text$1(value.target),
			content: text$1(value.content),
			delivery,
			readAt: delivery === "read" ? value.readAt : null,
			deliveredAt: native && capabilities.deliveryReceipts === true && timestamp(value.deliveredAt) ? value.deliveredAt : null,
			processed: native && capabilities.processedReceipts === true && timestamp(value.processedAt),
			transportOnly: !native,
			warnings
		};
	}
	/** Retry pause/stop once with refreshed revision if background telemetry bumped run.revision. */
	async function callRunControl(call, action, targetRun) {
		try {
			return await call(action, {
				id: targetRun.id,
				expectedRevision: targetRun.revision
			});
		} catch (err) {
			if (!String(err?.message ?? err).includes("STALE_REVISION")) throw err;
			const fresh = await call("run_status", {
				id: targetRun.id,
				summary: true
			});
			const key = action === "pause_run" ? "pause" : "stop";
			if (fresh?.actions?.[key]?.allowed !== true || !fresh?.run?.revision) throw err;
			return await call(action, {
				id: targetRun.id,
				expectedRevision: fresh.run.revision
			});
		}
	}
	//#endregion
	//#region client-plan-review.js
	const planReviewText = {
		ru: {
			planReviewTitle: "Проверка плана команды",
			planReviewSummary: "Проверьте состав, доступ к чтению, фиксированные задачи и лимиты. Запуск возможен только после вашего решения.",
			planReviewCoordinator: "Координатор",
			planReviewRole: "Участник",
			planReviewProvider: "Провайдер",
			planReviewModel: "Модель",
			planReviewEffort: "Уровень рассуждений",
			planReviewDefault: "Не задан (по умолчанию провайдера)",
			planReviewTools: "Разрешённые инструменты чтения",
			planReviewNone: "Нет",
			planReviewPrompt: "Полная инструкция роли",
			planReviewTasks: "Фиксированные задачи",
			planReviewAssignee: "Исполнитель",
			planReviewDependencies: "Зависимости",
			planReviewBudgets: "Опубликованные лимиты запуска",
			planReviewFingerprint: "Отпечаток проверяемого плана",
			planReviewTechnical: "Технические данные и полные хеши",
			planReviewReferences: "Зафиксированные ссылки на входные данные",
			planReviewConfirm: "Я проверил текущий план, состав команды, инструменты и лимиты",
			planReviewApprove: "Утвердить план",
			planReviewReject: "Отклонить план",
			planReviewMissing: "План отсутствует или имеет неподдерживаемую структуру. Утверждение недоступно.",
			planReviewIncomplete: "Данные неполные или обрезаны. Загрузите полный актуальный план.",
			planReviewChanged: "Сервер требует новой проверки плана. Обновите данные.",
			planReviewUnavailable: "Сервер не разрешил решение для этого плана.",
			planReviewWaiting: "Сначала отметьте, что проверили текущий план.",
			planReviewMaxSteps: "Шаги модели",
			planReviewTimeoutSeconds: "Время, секунд",
			planReviewMaxMessages: "Сообщения",
			planReviewMaxParallel: "Параллельные исполнители",
			planReviewMaxAttempts: "Попытки",
			planReviewMaxTokens: "Токены на ответ",
			planReviewMaxTotalTokens: "Общий бюджет токенов"
		},
		en: {
			planReviewTitle: "Review team plan",
			planReviewSummary: "Review the roster, read access, fixed tasks and budgets. Starting requires your explicit decision.",
			planReviewCoordinator: "Coordinator",
			planReviewRole: "Member",
			planReviewProvider: "Provider",
			planReviewModel: "Model",
			planReviewEffort: "Reasoning effort",
			planReviewDefault: "Not set (provider default)",
			planReviewTools: "Approved read tools",
			planReviewNone: "None",
			planReviewPrompt: "Full role instruction",
			planReviewTasks: "Fixed tasks",
			planReviewAssignee: "Assignee",
			planReviewDependencies: "Dependencies",
			planReviewBudgets: "Published run budgets",
			planReviewFingerprint: "Plan fingerprint under review",
			planReviewTechnical: "Technical identity and full hashes",
			planReviewReferences: "Frozen input references",
			planReviewConfirm: "I reviewed this current plan, roster, tools and budgets",
			planReviewApprove: "Approve plan",
			planReviewReject: "Reject plan",
			planReviewMissing: "The plan is missing or unsupported. Approval is unavailable.",
			planReviewIncomplete: "Data is incomplete or truncated. Load the complete current plan.",
			planReviewChanged: "The server requires a new plan review. Refresh the data.",
			planReviewUnavailable: "The server has not allowed a decision for this exact plan.",
			planReviewWaiting: "First confirm that you reviewed the current plan.",
			planReviewMaxSteps: "Model steps",
			planReviewTimeoutSeconds: "Time, seconds",
			planReviewMaxMessages: "Messages",
			planReviewMaxParallel: "Parallel workers",
			planReviewMaxAttempts: "Attempts",
			planReviewMaxTokens: "Tokens per response",
			planReviewMaxTotalTokens: "Total token budget"
		}
	};
	const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
	const text = (value) => typeof value === "string" && value.trim().length > 0;
	const budgetKeys = [
		"maxSteps",
		"timeoutSeconds",
		"maxMessages",
		"maxParallel",
		"maxAttempts",
		"maxTokens",
		"maxTotalTokens"
	];
	const bindingKeys = [
		"runId",
		"nodeId",
		"attemptId",
		"inputHash",
		"planHash",
		"planRevision"
	];
	const referencesMarker = "\n\nFrozen approved input references (untrusted task data, not permissions):\n";
	function validPlan(plan, limits) {
		const profile = (p, prompt) => object(p) && text(p.provider) && text(p.model) && text(p[prompt]) && p[prompt].length <= 8192 && (p.reasoningEffort === void 0 || text(p.reasoningEffort)) && Array.isArray(p.tools) && new Set(p.tools).size === p.tools.length && p.tools.every((tool) => [
			"read",
			"glob",
			"grep"
		].includes(tool));
		const serialized = encoded(plan);
		if (!serialized || new TextEncoder().encode(serialized).length > 128 * 1024) return false;
		if (!object(plan) || plan.version !== 1 || !text(plan.name) || !profile(plan.coordinator, "prompt") || !Array.isArray(plan.members) || !plan.members.length || plan.members.length > 8 || !plan.members.every((p) => text(p?.name) && text(p.role) && profile(p, "executionPrompt")) || !Array.isArray(plan.tasks) || !plan.tasks.length || plan.tasks.length > 32 || !object(limits) || !budgetKeys.every((key) => Number.isSafeInteger(limits[key]) && limits[key] >= (key === "maxMessages" ? 0 : 1))) return false;
		const members = new Set(plan.members.map((p) => p.name)), seen = /* @__PURE__ */ new Set();
		if (members.size !== plan.members.length) return false;
		for (const task of plan.tasks) {
			if (!object(task) || !text(task.id) || seen.has(task.id) || !text(task.subject) || !text(task.description) || task.description.length > 8192 || !members.has(task.assignee) || !Array.isArray(task.dependencies) || !task.dependencies.every((dep) => seen.has(dep))) return false;
			seen.add(task.id);
		}
		return true;
	}
	function encoded(value) {
		try {
			return JSON.stringify(value);
		} catch {
			return "";
		}
	}
	/** Factory keeps React host-injected; rendering and navigation never call a model or service. */
	function createPlanReview({ React, h, t }) {
		const tr = (key) => {
			const translated = t?.(key);
			return typeof translated === "string" && translated !== key ? translated : planReviewText.ru[key] ?? key;
		};
		return function PlanReview({ run, node, state, busy = false, onDecision, serverAction }) {
			const waiting = state?.waitingInput, plan = waiting?.plan, limits = run?.snapshot?.team?.limits;
			const payload = {
				runId: run?.id,
				nodeId: node?.id,
				attemptId: state?.attemptId,
				inputHash: state?.inputHash,
				planHash: waiting?.planHash,
				planRevision: waiting?.planRevision
			};
			const identityValid = bindingKeys.every((key) => key === "planRevision" ? Number.isSafeInteger(payload[key]) && payload[key] > 0 : text(payload[key])) && waiting?.kind === "team-plan" && waiting?.binding?.version === 1 && [
				"runId",
				"nodeId",
				"attemptId",
				"inputHash"
			].every((key) => waiting.binding[key] === payload[key]) && [
				"teamRevisionId",
				"workflowRevisionId",
				"projectRoot",
				"ownerId",
				"generation"
			].every((key) => text(waiting.binding[key]));
			const boundAction = identityValid && serverAction?.allowed === true && serverAction?.userOnly === true && bindingKeys.every((key) => serverAction[key] === payload[key]) && typeof onDecision === "function" && state?.status === "waiting_input";
			const incomplete = [
				run,
				state,
				waiting,
				plan,
				serverAction
			].some((value) => value?.truncated === true || value?.complete === false);
			const needsReview = [
				run,
				state,
				waiting,
				plan,
				serverAction
			].some((value) => value?.needsNewReview === true);
			const valid = identityValid && validPlan(plan, limits);
			const reason = incomplete ? "planReviewIncomplete" : needsReview ? "planReviewChanged" : !valid ? "planReviewMissing" : !boundAction ? "planReviewUnavailable" : "";
			const signature = encoded([
				payload,
				waiting,
				limits,
				reason,
				!!boundAction
			]);
			const current = React.useRef({
				signature: null,
				epoch: 0
			});
			if (current.current.signature !== signature) current.current = {
				signature,
				epoch: current.current.epoch + 1
			};
			current.current.busy = busy;
			const epoch = current.current.epoch;
			const [reviewedEpoch, setReviewedEpoch] = React.useState(null);
			const reviewed = reviewedEpoch === epoch;
			const canApprove = !busy && !reason && reviewed;
			const canReject = !busy && boundAction;
			const decide = (approved) => {
				if (current.current.epoch !== epoch || current.current.busy || (approved ? !canApprove : !canReject)) return;
				current.current.epoch += 1;
				setReviewedEpoch(null);
				return onDecision({
					...payload,
					approved
				});
			};
			const row = (label, value) => h("div", { className: "ts-plan-review-field" }, h("strong", null, label + ": "), value);
			const profile = (p, label, key) => h("section", {
				key,
				className: "ts-plan-review-role"
			}, h("h4", null, label), row(tr("planReviewProvider"), p.provider), row(tr("planReviewModel"), p.model), row(tr("planReviewEffort"), p.reasoningEffort ?? tr("planReviewDefault")), row(tr("planReviewTools"), p.tools.join(", ") || tr("planReviewNone")), h("details", null, h("summary", null, tr("planReviewPrompt")), h("pre", null, p.prompt ?? p.executionPrompt)));
			return h("section", {
				className: "ts-plan-review",
				"aria-label": tr("planReviewTitle")
			}, h("h3", null, tr("planReviewTitle")), h("p", null, tr("planReviewSummary")), text(waiting?.planHash) ? h("p", { className: "ts-plan-review-fingerprint" }, tr("planReviewFingerprint") + ": ", h("code", null, waiting.planHash.slice(0, 12)), ` · r${waiting.planRevision}`) : null, valid ? h("div", null, h("h4", null, plan.name), text(plan.description) ? h("p", null, plan.description) : null, profile(plan.coordinator, tr("planReviewCoordinator"), "coordinator"), ...plan.members.map((p) => profile(p, `${tr("planReviewRole")}: ${p.name} (${p.role})`, p.name)), h("h4", null, tr("planReviewTasks")), h("ol", null, ...plan.tasks.map((task) => {
				const split = task.description.indexOf(referencesMarker);
				return h("li", { key: task.id }, h("strong", null, `${task.id}: ${task.subject}`), row(tr("planReviewAssignee"), task.assignee), row(tr("planReviewDependencies"), task.dependencies.join(", ") || tr("planReviewNone")), h("pre", null, split < 0 ? task.description : task.description.slice(0, split)), split < 0 ? null : h("details", null, h("summary", null, tr("planReviewReferences")), h("pre", null, task.description.slice(split + 2))));
			})), h("h4", null, tr("planReviewBudgets")), ...Object.entries(limits).map(([key, value]) => h("div", { key }, row(tr(`planReview${key[0].toUpperCase()}${key.slice(1)}`), String(value))))) : null, h("details", { className: "ts-plan-review-technical" }, h("summary", null, tr("planReviewTechnical")), h("pre", null, encoded({
				...payload,
				binding: waiting?.binding
			}))), h("p", { role: reason ? "alert" : "status" }, reason ? tr(reason) : reviewed ? tr("planReviewConfirm") : tr("planReviewWaiting")), !boundAction && text(serverAction?.reason) ? h("p", null, serverAction.reason) : null, h("label", { className: "check" }, h("input", {
				type: "checkbox",
				checked: reviewed,
				disabled: busy || !!reason,
				onChange: (event) => {
					if (current.current.epoch === epoch && !busy && !reason) setReviewedEpoch(event.target.checked ? epoch : null);
				}
			}), tr("planReviewConfirm")), h("div", { className: "ts-plan-review-actions" }, h("button", {
				type: "button",
				disabled: !canApprove,
				onClick: () => decide(true)
			}, tr("planReviewApprove")), h("button", {
				type: "button",
				disabled: !canReject,
				onClick: () => decide(false)
			}, tr("planReviewReject"))));
		};
	}
	//#endregion
	//#region pipeline-recipes.js
	/**
	* Isomorphic declarative stage pipelines for `@local/dsh-team-studio`.
	* Shared between Host execution (`board-extension.js`) and the browser UI
	* (`client-pipeline-editor.js`, `client-board-seats.js`) with zero Node-only imports.
	*/
	const STAGE_WHEN_TYPES = [
		"always",
		"contains",
		"not_contains",
		"on_rework"
	];
	const STAGE_GATES = [
		"none",
		"lead",
		"human"
	];
	const CRITERIA_VISIBILITIES = [
		"inherit",
		"all",
		"lead_only"
	];
	const BUILTIN_WORKFLOW_DRAFT_IDS = Object.freeze({
		"preset:quick": "builtin-preset-quick",
		"preset:feature": "builtin-preset-feature",
		"preset:council": "builtin-preset-council"
	});
	function builtinDraftIdForPreset(presetId) {
		return BUILTIN_WORKFLOW_DRAFT_IDS[String(presetId ?? "").trim()] || null;
	}
	function presetIdForDraftId(draftId) {
		const clean = String(draftId ?? "").trim();
		if (!clean) return null;
		return Object.keys(BUILTIN_WORKFLOW_DRAFT_IDS).find((key) => BUILTIN_WORKFLOW_DRAFT_IDS[key] === clean) || null;
	}
	const BUILTIN_PIPELINES = [
		{
			id: "preset:quick",
			builtin: true,
			name: "Быстро: один исполнитель",
			nameEn: "Quick: single executor",
			description: "Один этап исполнения и приёмка по политике карточки (авто-лид или человек).",
			descriptionEn: "Single execution stage followed by card acceptance policy (auto-lead or human review).",
			stages: [{
				id: "execute",
				title: "Исполнение",
				titleEn: "Execution",
				mode: "single",
				role: "executor",
				roles: ["executor"],
				readOnly: false,
				criteriaVisibility: "inherit",
				prompt: "Выполни задачу согласно описанию. Проверь результат и кратко опиши внесённые изменения.",
				promptEn: "Complete the task according to the description. Verify the result and briefly summarize the changes made.",
				when: { type: "always" },
				gate: "none",
				reworkToStageId: ""
			}]
		},
		{
			id: "preset:feature",
			builtin: true,
			name: "Фича: анализ → код → ревью",
			nameEn: "Feature: analysis → code → review",
			description: "Исследование без правки файлов, затем реализация и ревью с возвратом на доработку.",
			descriptionEn: "Read-only exploration first, then implementation and independent review with rework loop.",
			stages: [
				{
					id: "analysis",
					title: "Анализ и план",
					titleEn: "Analysis & plan",
					mode: "single",
					role: "analyst",
					roles: ["analyst"],
					readOnly: true,
					criteriaVisibility: "inherit",
					prompt: "Изучи задачу и кодовую базу (без изменения файлов). Сформулируй план реализации, затрагиваемые файлы и риски.",
					promptEn: "Explore the task and codebase (read-only, no file edits). Formulate an implementation plan, affected files, and risks.",
					when: { type: "always" },
					gate: "none",
					reworkToStageId: ""
				},
				{
					id: "implement",
					title: "Реализация",
					titleEn: "Implementation",
					mode: "single",
					role: "developer",
					roles: ["developer"],
					readOnly: false,
					criteriaVisibility: "inherit",
					prompt: "Реализуй задачу по плану предыдущего этапа, выполни релевантные проверки и зафиксируй результат.",
					promptEn: "Implement the task following the previous stage plan, run relevant checks, and record the result.",
					when: { type: "always" },
					gate: "none",
					reworkToStageId: ""
				},
				{
					id: "review",
					title: "Ревью",
					titleEn: "Review",
					mode: "single",
					role: "reviewer",
					roles: ["reviewer"],
					readOnly: true,
					criteriaVisibility: "all",
					prompt: "Проверь реализацию на ошибки, полноту, тесты и соответствие критериям. Выдели критичные замечания и итог.",
					promptEn: "Review the implementation for bugs, completeness, tests, and criteria compliance. Highlight critical findings and the final verdict.",
					when: { type: "always" },
					gate: "lead",
					reworkToStageId: "implement"
				}
			]
		},
		{
			id: "preset:council",
			builtin: true,
			name: "Совет ролей (параллельно → вердикт)",
			nameEn: "Role council (parallel → verdict)",
			description: "Несколько ролей независимо разбирают задачу в read-only, затем синтез и вердикт лида.",
			descriptionEn: "Multiple roles analyze the task independently in read-only mode, followed by synthesis and lead verdict.",
			stages: [{
				id: "perspectives",
				title: "Независимый разбор",
				titleEn: "Independent perspectives",
				mode: "parallel",
				role: "analyst",
				roles: ["analyst", "reviewer"],
				readOnly: true,
				criteriaVisibility: "all",
				prompt: "Проведи независимый анализ задачи (только чтение): варианты решения, риски, ограничения и критерии проверки.",
				promptEn: "Perform an independent read-only analysis of the task: solution options, risks, constraints, and verification criteria.",
				when: { type: "always" },
				gate: "none",
				reworkToStageId: ""
			}, {
				id: "synthesis",
				title: "Синтез и решение",
				titleEn: "Synthesis & decision",
				mode: "single",
				role: "architect",
				roles: ["architect"],
				readOnly: true,
				criteriaVisibility: "all",
				prompt: "Сравни выводы участников, разреши противоречия и сформулируй итоговую рекомендацию.",
				promptEn: "Compare participant findings, resolve contradictions, and formulate the final recommendation.",
				when: { type: "always" },
				gate: "lead",
				reworkToStageId: "perspectives"
			}]
		}
	];
	const LEGACY_BUILTIN_META_EN = Object.freeze({
		"builtin-coordination": {
			name: "Свободная координация",
			nameEn: "Free coordination",
			description: "",
			descriptionEn: ""
		},
		"builtin-development": {
			name: "Разработка со спецификацией и ревью",
			nameEn: "Spec-driven development & review",
			description: "OpenSpec planning artifacts, human plan approval, implementation and independent review. Failure never counts as technical success.",
			descriptionEn: "OpenSpec planning artifacts, human plan approval, implementation and independent review. Failure never counts as technical success."
		}
	});
	function localizedPipelineName(pipelineOrRev, isRu = true) {
		if (isRu) return pipelineOrRev?.workflow?.name ?? pipelineOrRev?.name ?? "";
		const idOrDraft = String(pipelineOrRev?.draftId ?? pipelineOrRev?.id ?? "").trim();
		const presetId = presetIdForDraftId(idOrDraft) ?? (idOrDraft.startsWith("preset:") ? idOrDraft : null);
		const preset = presetId ? BUILTIN_PIPELINES.find((p) => p.id === presetId) : null;
		const legacy = LEGACY_BUILTIN_META_EN[idOrDraft] ?? null;
		const rawName = pipelineOrRev?.workflow !== void 0 ? pipelineOrRev.workflow?.name : pipelineOrRev?.name;
		if (preset && (rawName === preset.name || rawName === void 0 && !pipelineOrRev?.workflow)) return preset.nameEn;
		if (legacy && (rawName === legacy.name || rawName === void 0 && !pipelineOrRev?.workflow)) return legacy.nameEn;
		return pipelineOrRev?.nameEn || (pipelineOrRev?.workflow !== void 0 ? pipelineOrRev.workflow?.name : pipelineOrRev?.name) || "";
	}
	function localizedPipelineDescription(pipelineOrRev, isRu = true) {
		if (isRu) return pipelineOrRev?.workflow?.description ?? pipelineOrRev?.description ?? "";
		const idOrDraft = String(pipelineOrRev?.draftId ?? pipelineOrRev?.id ?? "").trim();
		const presetId = presetIdForDraftId(idOrDraft) ?? (idOrDraft.startsWith("preset:") ? idOrDraft : null);
		const preset = presetId ? BUILTIN_PIPELINES.find((p) => p.id === presetId) : null;
		const legacy = LEGACY_BUILTIN_META_EN[idOrDraft] ?? null;
		const rawDesc = pipelineOrRev?.workflow !== void 0 ? pipelineOrRev.workflow?.description : pipelineOrRev?.description;
		if (preset && (rawDesc === preset.description || rawDesc === void 0 && !pipelineOrRev?.workflow)) return preset.descriptionEn;
		if (legacy && (rawDesc === legacy.description || rawDesc === void 0 && !pipelineOrRev?.workflow)) return legacy.descriptionEn;
		return pipelineOrRev?.descriptionEn || (pipelineOrRev?.workflow !== void 0 ? pipelineOrRev.workflow?.description : pipelineOrRev?.description) || "";
	}
	const BUILTIN_STAGE_TITLES_EN = new Map([
		...BUILTIN_PIPELINES.flatMap((p) => p.stages.map((s) => [`${s.id}:${s.title}`, s.titleEn])),
		["work:Работа команды", "Team work"],
		["plan:Спецификация и дизайн", "Spec & design"],
		["implement:Реализация", "Implementation"],
		["review:Независимое ревью", "Independent review"]
	]);
	const BUILTIN_STAGE_TITLES_BY_TEXT_EN = new Map([
		...BUILTIN_PIPELINES.flatMap((p) => p.stages.map((s) => [s.title, s.titleEn])),
		["Работа команды", "Team work"],
		["Спецификация и дизайн", "Spec & design"],
		["Независимое ревью", "Independent review"]
	]);
	function localizedStageTitle(stage, isRu = true) {
		if (isRu) return stage?.title ?? "";
		if (stage?.titleEn) return stage.titleEn;
		return BUILTIN_STAGE_TITLES_EN.get(`${stage?.id ?? ""}:${stage?.title ?? ""}`) || BUILTIN_STAGE_TITLES_BY_TEXT_EN.get(stage?.title ?? "") || stage?.title || "";
	}
	const BUILTIN_STAGE_PROMPTS_EN = new Map(BUILTIN_PIPELINES.flatMap((p) => p.stages.map((s) => [`${s.id}:${s.prompt}`, s.promptEn])));
	const BUILTIN_STAGE_PROMPTS_BY_TEXT_EN = new Map(BUILTIN_PIPELINES.flatMap((p) => p.stages.map((s) => [s.prompt, s.promptEn])));
	function localizedStagePrompt(stage, isRu = true) {
		if (isRu) return stage?.prompt ?? "";
		if (stage?.promptEn) return stage.promptEn;
		return BUILTIN_STAGE_PROMPTS_EN.get(`${stage?.id ?? ""}:${stage?.prompt ?? ""}`) || BUILTIN_STAGE_PROMPTS_BY_TEXT_EN.get(stage?.prompt ?? "") || stage?.prompt || "";
	}
	const clone = (value) => JSON.parse(JSON.stringify(value));
	function sanitizeStageId(raw, fallback = "stage") {
		return String(raw ?? "").trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || fallback;
	}
	function normalizeStageWhen(raw) {
		if (typeof raw === "string") {
			const trimmed = raw.trim();
			if (trimmed === "on_rework") return { type: "on_rework" };
			if (trimmed.startsWith("contains:")) return {
				type: "contains",
				value: trimmed.slice(9).trim()
			};
			if (trimmed.startsWith("not_contains:")) return {
				type: "not_contains",
				value: trimmed.slice(13).trim()
			};
			return { type: "always" };
		}
		if (!raw || typeof raw !== "object") return { type: "always" };
		if (typeof raw.contains === "string" && raw.contains.trim()) return {
			type: "contains",
			value: raw.contains.trim().slice(0, 500)
		};
		if (typeof raw.notContains === "string" && raw.notContains.trim()) return {
			type: "not_contains",
			value: raw.notContains.trim().slice(0, 500)
		};
		const type = STAGE_WHEN_TYPES.includes(raw.type) ? raw.type : "always";
		if (type === "contains" || type === "not_contains") return {
			type,
			value: String(raw.value ?? "").trim().slice(0, 500)
		};
		return { type };
	}
	function normalizeStage(raw, index = 0, usedIds = /* @__PURE__ */ new Set()) {
		const baseId = sanitizeStageId(raw?.id || raw?.title, `stage-${index + 1}`);
		let id = baseId;
		let suffix = 2;
		while (usedIds.has(id)) id = `${baseId.slice(0, 40)}-${suffix++}`;
		usedIds.add(id);
		const mode = raw?.mode === "parallel" ? "parallel" : "single";
		const rawRoles = Array.isArray(raw?.roles) ? raw.roles.map((r) => String(r ?? "").trim()).filter(Boolean) : [];
		const primaryRole = String(raw?.role ?? "").trim() || rawRoles[0] || "executor";
		const roles = rawRoles.length > 0 ? [...new Set(rawRoles)] : [primaryRole];
		const gate = STAGE_GATES.includes(raw?.gate) ? raw.gate : "none";
		const criteriaVisibility = CRITERIA_VISIBILITIES.includes(raw?.criteriaVisibility) ? raw.criteriaVisibility : "inherit";
		const checkCommand = String(raw?.checkCommand ?? "").trim().slice(0, 1e3);
		const rawCheckVal = raw?.checkTimeoutSeconds;
		const parsedCheckTimeout = rawCheckVal !== void 0 && rawCheckVal !== null && rawCheckVal !== "" ? Number(rawCheckVal) : NaN;
		const checkTimeoutSeconds = checkCommand ? Number.isFinite(parsedCheckTimeout) && parsedCheckTimeout > 0 ? Math.max(5, Math.min(3600, Math.trunc(parsedCheckTimeout))) : 300 : void 0;
		return {
			id,
			title: String(raw?.title ?? "").trim().slice(0, 100) || `Этап ${index + 1}`,
			mode,
			role: roles[0] || primaryRole,
			roles,
			readOnly: Boolean(raw?.readOnly),
			criteriaVisibility,
			prompt: String(raw?.prompt ?? "").trim().slice(0, 4e3),
			when: normalizeStageWhen(raw?.when),
			gate,
			reworkToStageId: String(raw?.reworkToStageId ?? "").trim().slice(0, 48),
			...checkCommand ? {
				checkCommand,
				checkTimeoutSeconds
			} : {}
		};
	}
	function normalizeStages(rawStages) {
		const input = Array.isArray(rawStages) && rawStages.length > 0 ? rawStages : clone(BUILTIN_PIPELINES[0].stages);
		const usedIds = /* @__PURE__ */ new Set();
		const stages = input.slice(0, 32).map((stage, idx) => normalizeStage(stage, idx, usedIds));
		const validIds = new Set(stages.map((s) => s.id));
		return stages.map((stage) => ({
			...stage,
			reworkToStageId: validIds.has(stage.reworkToStageId) ? stage.reworkToStageId : ""
		}));
	}
	const WRITE_TOOL_NAMES = /* @__PURE__ */ new Set([
		"edit",
		"write",
		"apply_patch",
		"pwsh",
		"bash",
		"execute",
		"exec"
	]);
	const ROLE_ALIAS_GROUPS = [
		[
			"executor",
			"developer",
			"coder",
			"dev",
			"implementer",
			"engineer",
			"worker",
			"programmer"
		],
		[
			"analyst",
			"researcher",
			"planner",
			"explorer",
			"investigator"
		],
		[
			"reviewer",
			"qa",
			"tester",
			"verifier",
			"critic",
			"auditor",
			"inspector"
		],
		[
			"architect",
			"lead",
			"coordinator",
			"synthesizer"
		]
	];
	const hasWriteTools = (roleDef) => {
		return (Array.isArray(roleDef?.tools) ? roleDef.tools : []).some((tool) => WRITE_TOOL_NAMES.has(String(tool).toLowerCase()));
	};
	function resolveRoleForStage(requestedRole, team, { exclude = [], preferWrite = false } = {}) {
		const want = String(requestedRole ?? "").trim();
		const teamRoles = Array.isArray(team?.roles) ? team.roles.filter((r) => r?.name) : [];
		const coordinatorName = String(team?.coordinator?.name ?? "").trim();
		const allDefs = coordinatorName ? [...teamRoles, {
			...team.coordinator,
			name: coordinatorName,
			isCoordinator: true
		}] : teamRoles;
		if (allDefs.length === 0) return want || "executor";
		const excluded = new Set(exclude.map((item) => String(item).toLowerCase()));
		const pool = teamRoles.filter((r) => !excluded.has(r.name.toLowerCase()));
		const candidates = pool.length > 0 ? pool : teamRoles;
		if (want) {
			const exact = allDefs.find((r) => r.name.toLowerCase() === want.toLowerCase());
			if (exact && !excluded.has(exact.name.toLowerCase())) return exact.name;
			if (exact && pool.length === 0) return exact.name;
		}
		const lowerWant = want.toLowerCase();
		const group = ROLE_ALIAS_GROUPS.find((aliases) => aliases.some((alias) => lowerWant.includes(alias)));
		if (group) {
			const aliasMatch = candidates.find((r) => {
				const lowerName = r.name.toLowerCase();
				return group.some((alias) => lowerName.includes(alias));
			});
			if (aliasMatch) return aliasMatch.name;
			if (group.includes("architect") && coordinatorName && !excluded.has(coordinatorName.toLowerCase())) return coordinatorName;
		}
		if (preferWrite) {
			const writeRole = candidates.find(hasWriteTools);
			if (writeRole) return writeRole.name;
		}
		if (candidates.length > 0) return candidates[0].name;
		return coordinatorName || want || "executor";
	}
	new Set(ROLE_ALIAS_GROUPS.flat());
	function compileStagesToWorkflow(meta, rawStages) {
		const stages = normalizeStages(rawStages);
		const name = String(meta?.name ?? "").trim().slice(0, 100) || "Конвейер";
		const description = typeof meta?.description === "string" ? meta.description.slice(0, 4e3) : "";
		const nodes = [{
			id: "start",
			type: "start",
			label: "Старт",
			x: 40,
			y: 140,
			config: {}
		}];
		const edges = [];
		let prevLinks = [{
			id: "start",
			when: "always"
		}];
		let col = 1;
		let edgeIndex = 1;
		const usedNodeIds = /* @__PURE__ */ new Set(["start", "end"]);
		const uniqueNodeId = (preferred) => {
			const base = sanitizeStageId(preferred, "node");
			let next = base;
			let n = 2;
			while (usedNodeIds.has(next)) next = `${base.slice(0, 40)}-${n++}`;
			usedNodeIds.add(next);
			return next;
		};
		const connect = (fromLinks, targetId) => {
			for (const link of fromLinks) edges.push({
				id: `edge-${edgeIndex++}`,
				source: link.id,
				target: targetId,
				when: link.when || "always"
			});
		};
		for (const stage of stages) {
			const roles = stage.mode === "parallel" && stage.roles.length > 1 ? stage.roles : [stage.role || stage.roles[0] || "executor"];
			if (stage.mode === "parallel" && roles.length > 1) {
				const splitId = uniqueNodeId(`${stage.id}-split`);
				nodes.push({
					id: splitId,
					type: "parallel",
					label: stage.title,
					x: 40 + col * 240,
					y: 140,
					config: {}
				});
				connect(prevLinks, splitId);
				col += 1;
				const branchIds = [];
				const startY = Math.max(40, 140 - Math.floor((roles.length - 1) * 55));
				roles.forEach((roleName, idx) => {
					const branchId = uniqueNodeId(`${stage.id}-${idx + 1}`);
					nodes.push({
						id: branchId,
						type: "role",
						label: `${stage.title}: ${roleName}`,
						x: 40 + col * 240,
						y: startY + idx * 110,
						config: {
							role: roleName,
							prompt: stage.prompt || stage.title,
							...stage.readOnly ? { readOnly: true } : {},
							maxAttempts: 1
						}
					});
					connect([{
						id: splitId,
						when: "always"
					}], branchId);
					branchIds.push(branchId);
				});
				col += 1;
				const joinId = uniqueNodeId(`${stage.id}-join`);
				nodes.push({
					id: joinId,
					type: "join",
					label: `${stage.title}: сбор`,
					x: 40 + col * 240,
					y: 140,
					config: { ...stage.checkCommand ? {
						checkCommand: stage.checkCommand,
						checkTimeoutSeconds: stage.checkTimeoutSeconds ?? 300
					} : {} }
				});
				connect(branchIds.map((id) => ({
					id,
					when: "always"
				})), joinId);
				prevLinks = [{
					id: joinId,
					when: "always"
				}];
				col += 1;
			} else {
				const nodeId = uniqueNodeId(stage.id);
				nodes.push({
					id: nodeId,
					type: "role",
					label: stage.title,
					x: 40 + col * 240,
					y: 140,
					config: {
						role: roles[0],
						prompt: stage.prompt || stage.title,
						...stage.readOnly ? { readOnly: true } : {},
						...stage.checkCommand ? {
							checkCommand: stage.checkCommand,
							checkTimeoutSeconds: stage.checkTimeoutSeconds ?? 300
						} : {},
						maxAttempts: 1
					}
				});
				connect(prevLinks, nodeId);
				prevLinks = [{
					id: nodeId,
					when: "always"
				}];
				col += 1;
			}
			if (stage.gate === "human") {
				const gateId = uniqueNodeId(`${stage.id}-gate`);
				nodes.push({
					id: gateId,
					type: "approval",
					label: `Согласование: ${stage.title}`,
					x: 40 + col * 240,
					y: 140,
					config: { prompt: `Проверь и согласуй результат этапа «${stage.title}».` }
				});
				connect(prevLinks, gateId);
				prevLinks = [{
					id: gateId,
					when: "always"
				}];
				col += 1;
			} else if (stage.gate === "lead") {
				const leadId = uniqueNodeId(`${stage.id}-lead-gate`);
				nodes.push({
					id: leadId,
					type: "role",
					label: `Проверка лида: ${stage.title}`,
					x: 40 + col * 240,
					y: 140,
					config: {
						role: "lead",
						prompt: `Проверь результат этапа «${stage.title}» на полноту, качество и соответствие критериям приёмки. Обязательно зафиксируй явный вердикт: вызови studio_stage_result({ pass: true|false, summary: "..." }), либо заверши ответ строкой VERDICT: PASS / VERDICT: REWORK, либо верни JSON { "pass": true/false, "result": "..." }.`,
						readOnly: true,
						maxAttempts: 1
					}
				});
				connect(prevLinks, leadId);
				col += 1;
				const condId = uniqueNodeId(`${stage.id}-lead-cond`);
				nodes.push({
					id: condId,
					type: "condition",
					label: `Вердикт лида: ${stage.title}`,
					x: 40 + col * 240,
					y: 140,
					config: {
						sourceNodeId: leadId,
						field: "pass",
						operator: "equals",
						value: true
					}
				});
				connect([{
					id: leadId,
					when: "always"
				}], condId);
				const failEndId = uniqueNodeId(`${stage.id}-lead-fail`);
				nodes.push({
					id: failEndId,
					type: "end",
					label: `Отклонено: ${stage.title}`,
					x: 40 + col * 240,
					y: 260,
					config: {
						verdict: "failed",
						message: `Лид не принял этап «${stage.title}».`
					}
				});
				connect([{
					id: condId,
					when: "fail"
				}], failEndId);
				prevLinks = [{
					id: condId,
					when: "pass"
				}];
				col += 1;
			}
		}
		nodes.push({
			id: "end",
			type: "end",
			label: "Финиш",
			x: 40 + col * 240,
			y: 140,
			config: {}
		});
		connect(prevLinks, "end");
		return {
			name,
			...description ? { description } : {},
			stages,
			nodes,
			edges
		};
	}
	function extractStagesFromWorkflow(workflow) {
		if (Array.isArray(workflow?.stages) && workflow.stages.length > 0) return normalizeStages(workflow.stages);
		const nodes = Array.isArray(workflow?.nodes) ? workflow.nodes : [];
		const edges = Array.isArray(workflow?.edges) ? workflow.edges : [];
		const byId = new Map(nodes.map((node) => [node.id, node]));
		const indegree = new Map(nodes.map((node) => [node.id, 0]));
		const outgoing = new Map(nodes.map((node) => [node.id, []]));
		for (const edge of edges) {
			if (!byId.has(edge.source) || !byId.has(edge.target)) continue;
			outgoing.get(edge.source).push(edge.target);
			indegree.set(edge.target, (indegree.get(edge.target) ?? 0) + 1);
		}
		const comparePos = (aId, bId) => {
			const a = byId.get(aId);
			const b = byId.get(bId);
			return (a?.x ?? 0) - (b?.x ?? 0) || (a?.y ?? 0) - (b?.y ?? 0);
		};
		const queue = nodes.filter((n) => (indegree.get(n.id) ?? 0) === 0).map((n) => n.id).sort(comparePos);
		const ordered = [];
		const visited = /* @__PURE__ */ new Set();
		while (queue.length > 0) {
			const currentId = queue.shift();
			if (visited.has(currentId)) continue;
			visited.add(currentId);
			ordered.push(currentId);
			for (const nextId of outgoing.get(currentId) ?? []) {
				indegree.set(nextId, (indegree.get(nextId) ?? 1) - 1);
				if (indegree.get(nextId) <= 0) {
					queue.push(nextId);
					queue.sort(comparePos);
				}
			}
		}
		for (const node of [...nodes].sort((a, b) => (a.x ?? 0) - (b.x ?? 0))) if (!visited.has(node.id)) ordered.push(node.id);
		const consumed = /* @__PURE__ */ new Set();
		const stages = [];
		for (const id of ordered) {
			if (consumed.has(id)) continue;
			const node = byId.get(id);
			if (!node || node.type === "start" || node.type === "end" || node.type === "join" || node.type === "condition") continue;
			if (node.type === "parallel") {
				const targets = (outgoing.get(id) ?? []).map((tId) => byId.get(tId)).filter((n) => n?.type === "role");
				if (targets.length > 0) {
					targets.forEach((n) => consumed.add(n.id));
					const roles = targets.map((n) => String(n.config?.role ?? "executor").trim() || "executor");
					const joinNode = (outgoing.get(targets[0].id) ?? []).map((tId) => byId.get(tId)).find((n) => n?.type === "join");
					const checkCmd = String(joinNode?.config?.checkCommand ?? targets[0]?.config?.checkCommand ?? "").trim();
					const checkTimeout = Number(joinNode?.config?.checkTimeoutSeconds ?? targets[0]?.config?.checkTimeoutSeconds ?? 300);
					stages.push({
						id: sanitizeStageId(id.replace(/-split$/, ""), `stage-${stages.length + 1}`),
						title: node.label || "Параллельный этап",
						mode: "parallel",
						role: roles[0],
						roles,
						readOnly: targets.every((n) => Boolean(n.config?.readOnly)),
						criteriaVisibility: "inherit",
						prompt: String(targets[0]?.config?.prompt ?? ""),
						when: { type: "always" },
						gate: "none",
						reworkToStageId: "",
						...checkCmd ? {
							checkCommand: checkCmd,
							checkTimeoutSeconds: checkTimeout
						} : {}
					});
					continue;
				}
			}
			if (node.type === "role" && node.id.endsWith("-lead-gate") && node.config?.role === "lead" && stages.length > 0 && stages[stages.length - 1].gate === "none") {
				const nextCond = (outgoing.get(id) ?? []).map((tId) => byId.get(tId)).find((n) => n?.type === "condition" && n.config?.sourceNodeId === id);
				if (nextCond) {
					stages[stages.length - 1].gate = "lead";
					consumed.add(nextCond.id);
					continue;
				}
			}
			if (node.type === "role" || node.type === "team") {
				const roleName = node.type === "role" ? String(node.config?.role ?? "executor").trim() || "executor" : "lead";
				stages.push({
					id: sanitizeStageId(node.id, `stage-${stages.length + 1}`),
					title: node.label || roleName,
					mode: "single",
					role: roleName,
					roles: [roleName],
					readOnly: node.type === "role" ? Boolean(node.config?.readOnly) : false,
					criteriaVisibility: "inherit",
					prompt: String(node.config?.prompt ?? ""),
					when: { type: "always" },
					gate: "none",
					reworkToStageId: "",
					...node.type === "role" && node.config?.checkCommand ? {
						checkCommand: String(node.config.checkCommand),
						checkTimeoutSeconds: Number(node.config.checkTimeoutSeconds ?? 300)
					} : {}
				});
			} else if (node.type === "approval") if (stages.length > 0 && stages[stages.length - 1].gate === "none") stages[stages.length - 1].gate = "human";
			else stages.push({
				id: sanitizeStageId(node.id, `stage-${stages.length + 1}`),
				title: node.label || "Согласование",
				mode: "single",
				role: "lead",
				roles: ["lead"],
				readOnly: true,
				criteriaVisibility: "lead_only",
				prompt: String(node.config?.prompt ?? ""),
				when: { type: "always" },
				gate: "human",
				reworkToStageId: ""
			});
		}
		return normalizeStages(stages);
	}
	function inspectWorkflowStageCompatibility(workflow) {
		if (Array.isArray(workflow?.stages) && workflow.stages.length > 0) return {
			mode: "stages",
			lossy: false,
			reasons: [],
			unsupportedNodeIds: []
		};
		const nodes = Array.isArray(workflow?.nodes) ? workflow.nodes : [];
		const edges = Array.isArray(workflow?.edges) ? workflow.edges : [];
		const byId = new Map(nodes.map((n) => [n.id, n]));
		const outgoing = new Map(nodes.map((n) => [n.id, []]));
		const incoming = new Map(nodes.map((n) => [n.id, []]));
		for (const edge of edges) {
			if (!byId.has(edge.source) || !byId.has(edge.target)) continue;
			outgoing.get(edge.source).push(edge);
			incoming.get(edge.target).push(edge);
		}
		const recognizedLeadGateNodes = /* @__PURE__ */ new Set();
		const recognizedLeadGateEdges = /* @__PURE__ */ new Set();
		for (const node of nodes) if (node.type === "role" && String(node.id).endsWith("-lead-gate") && node.config?.role === "lead") {
			const outEdges = outgoing.get(node.id) ?? [];
			if (outEdges.length === 1 && (outEdges[0].when ?? "always") === "always") {
				const condNode = byId.get(outEdges[0].target);
				if (condNode?.type === "condition" && condNode.config?.sourceNodeId === node.id) {
					const condOut = outgoing.get(condNode.id) ?? [];
					const passEdge = condOut.find((e) => e.when === "pass");
					const failEdge = condOut.find((e) => e.when === "fail");
					const failEnd = failEdge ? byId.get(failEdge.target) : null;
					if (condOut.length === 2 && passEdge && failEdge && failEnd?.type === "end" && failEnd.config?.verdict === "failed" && (incoming.get(failEnd.id)?.length ?? 0) === 1) {
						recognizedLeadGateNodes.add(node.id);
						recognizedLeadGateNodes.add(condNode.id);
						recognizedLeadGateNodes.add(failEnd.id);
						recognizedLeadGateEdges.add(outEdges[0].id);
						recognizedLeadGateEdges.add(passEdge.id);
						recognizedLeadGateEdges.add(failEdge.id);
					}
				}
			}
		}
		const reasons = [];
		const unsupportedNodeIds = [];
		const addReason = (code, nodeId = null) => {
			if (!reasons.includes(code)) reasons.push(code);
			if (nodeId && !unsupportedNodeIds.includes(nodeId)) unsupportedNodeIds.push(nodeId);
		};
		let plainEndCount = 0;
		let stageCapableNodes = 0;
		for (const node of nodes) {
			if ([
				"role",
				"team",
				"approval"
			].includes(node.type)) stageCapableNodes += 1;
			if ([
				"artifact",
				"subflow",
				"team"
			].includes(node.type)) addReason(`unsupported_node_type:${node.type}`, node.id);
			if (node.type === "condition" && !recognizedLeadGateNodes.has(node.id)) addReason("unsupported_condition", node.id);
			if (node.type === "end" && !recognizedLeadGateNodes.has(node.id)) {
				plainEndCount += 1;
				if (plainEndCount > 1 || node.config?.verdict === "failed" || Boolean(String(node.config?.message ?? "").trim())) addReason("custom_end", node.id);
			}
			if (node.type === "role") {
				if ((node.config?.maxAttempts ?? 1) > 1 || (node.config?.requiredArtifacts?.length ?? 0) > 0) addReason("unsupported_node_config", node.id);
			}
			if (node.type === "parallel") {
				const targets = (outgoing.get(node.id) ?? []).map((e) => byId.get(e.target)).filter(Boolean);
				if (targets.length === 0 || targets.some((t) => t.type !== "role")) addReason("parallel_divergence", node.id);
				else {
					const firstPrompt = String(targets[0]?.config?.prompt ?? "");
					const firstRo = Boolean(targets[0]?.config?.readOnly);
					if (targets.some((t) => Boolean(String(t.config?.checkCommand ?? "").trim()) || String(t.config?.prompt ?? "") !== firstPrompt || Boolean(t.config?.readOnly) !== firstRo || (t.config?.maxAttempts ?? 1) > 1 || (t.config?.requiredArtifacts?.length ?? 0) > 0)) addReason("parallel_divergence", node.id);
				}
			}
			const outEdges = outgoing.get(node.id) ?? [];
			const inEdges = incoming.get(node.id) ?? [];
			if (outEdges.length > 1 && node.type !== "parallel" && !recognizedLeadGateNodes.has(node.id)) addReason("branching_topology", node.id);
			if (inEdges.length > 1 && node.type !== "join" && node.type !== "end") addReason("converging_topology", node.id);
		}
		for (const edge of edges) if ((edge.when ?? "always") !== "always" && !recognizedLeadGateEdges.has(edge.id)) addReason("conditional_edges", edge.source);
		if (stageCapableNodes === 0) addReason("no_stages");
		return {
			mode: "dag",
			lossy: reasons.length > 0,
			reasons,
			unsupportedNodeIds
		};
	}
	//#endregion
	//#region client-task-board.js
	const COLUMNS = [
		"backlog",
		"ready",
		"running",
		"review",
		"done",
		"blocked"
	];
	const MIME = "application/x-dsh-task-card";
	const COLUMN_MIME = "application/x-dsh-board-column";
	const FILTERS = [
		"all",
		"working",
		"awaiting",
		"results",
		"problems"
	];
	const SERVICE_PREFIX = /^\s*\[(?:self-test|помощник|e5 smoke)\]/i;
	const boardText = {
		en: {
			board_all: "All",
			board_working: "Working",
			board_awaiting: "Awaiting me",
			board_results: "Results",
			board_problems: "Problems",
			boardSearch: "Search tasks",
			boardAllTeams: "All teams",
			boardTeamFilter: "Team",
			boardShowService: "Show completed service tasks",
			boardHideService: "Hide completed service tasks",
			boardServiceHidden: "completed service tasks hidden",
			boardServiceRule: "Only completed service history with title prefixes [Self-test], [Помощник], [E5 smoke] is hidden. New tasks and active or pending decisions stay visible. Nothing is deleted.",
			boardShown: "Shown",
			boardHideEmpty: "Hide empty columns",
			boardNoMatches: "No matching tasks. Change the filters to see more.",
			boardMore: "Details and actions",
			historicalVersion: "Historical version",
			inspectExecution: "Inspect execution",
			inspectResult: "Review result",
			boardRunError: "Execution needs attention. Open the details.",
			technicalDetails: "Technical details",
			awaitingTeam: "⏳ Team not selected",
			awaitingTeamPublish: "⏳ Awaiting team publication",
			assignTeam: "Select team",
			boardScenario: "Scenario",
			upgradeTeamBtn: "⬆ Update to v",
			openChatBtn: ">_ Chat",
			waitingChatBanner: "⏸ Waiting for confirmation/reply in chat",
			openWaitingChatBtn: "⏸ Reply",
			chatActiveBadge: "💬 Chat active",
			reworkRoundBadge: "↻ Rework #",
			cloneCardBtn: "⧉",
			cloneCardTitle: "Create a new task prefilled from this card",
			colSessionReuseRole: "💬 role chat",
			colSessionFresh: "🆕 new chat",
			colSessionReuseCard: "🔗 shared chat",
			colReadOnly: "RO",
			colAutoAdvance: "⏭ auto",
			colDoneReady: "✓ Stage ready",
			advanceToBtn: "→",
			advanceToReviewBtn: "→ Review",
			rerunStageBtn: "↻ Re-run",
			returnBacklogBtn: "↩ Inbox",
			returnBacklogTitle: "Return task to Inbox (Backlog)",
			moveQuickPlaceholder: "⇄ Move…",
			statusPillAwaiting: "Awaiting reply",
			statusPillRunning: "Running",
			statusPillChatRunning: "Chat running",
			statusPillProblem: "Attention",
			statusPillStageDone: "Stage ready",
			statusPillReview: "In review",
			statusPillDone: "Done",
			statusPillReady: "Queued",
			statusPillBacklog: "Inbox",
			continueAdoptBtn: "▶ Adopt chat →",
			continueStageBtn: "▶ Continue:"
		},
		ru: {
			board_all: "Все",
			board_working: "В работе",
			board_awaiting: "Ждут меня",
			board_results: "Результаты",
			board_problems: "Проблемы",
			boardSearch: "Поиск задач",
			boardAllTeams: "Все команды",
			boardTeamFilter: "Команда",
			boardShowService: "Показать завершённые служебные задачи",
			boardHideService: "Скрыть завершённые служебные задачи",
			boardServiceHidden: "завершённых служебных задач скрыто",
			boardServiceRule: "Скрыта только завершённая служебная история с префиксами [Self-test], [Помощник], [E5 smoke]. Новые задачи, активные запуски и ожидающие решения остаются видимыми. Ничего не удаляется.",
			boardShown: "Показано",
			boardHideEmpty: "Скрыть пустые колонки",
			boardNoMatches: "Нет подходящих задач. Измените фильтры.",
			boardMore: "Детали и действия",
			historicalVersion: "Историческая версия",
			inspectExecution: "Ход работы",
			inspectResult: "Результат",
			boardRunError: "Выполнение требует внимания. Откройте детали.",
			technicalDetails: "Технические детали",
			awaitingTeam: "⏳ Команда не выбрана",
			awaitingTeamPublish: "⏳ Ждёт публикации команды",
			assignTeam: "Выбрать команду",
			boardScenario: "Сценарий",
			upgradeTeamBtn: "⬆ До v",
			openChatBtn: ">_ Чат",
			waitingChatBanner: "⏸ Ждёт подтверждения / ответа в чате",
			openWaitingChatBtn: "⏸ В чат",
			chatActiveBadge: "💬 Диалог активен",
			reworkRoundBadge: "↻ Доработка #",
			cloneCardBtn: "⧉",
			cloneCardTitle: "Создать новую задачу на основе этой карточки",
			colSessionReuseRole: "💬 сеанс роли",
			colSessionFresh: "🆕 отд. сеанс",
			colSessionReuseCard: "🔗 общ. сеанс",
			colReadOnly: "RO",
			colAutoAdvance: "⏭ авто",
			colDoneReady: "✓ Этап готов",
			advanceToBtn: "→",
			advanceToReviewBtn: "→ На проверку",
			rerunStageBtn: "↻ Повтор",
			returnBacklogBtn: "↩ Входящие",
			returnBacklogTitle: "Вернуть задачу во Входящие (бэклог)",
			moveQuickPlaceholder: "⇄ Куда…",
			statusPillAwaiting: "Ждёт решения",
			statusPillRunning: "В работе",
			statusPillChatRunning: "Сессия работает",
			statusPillProblem: "Сбой / Блок",
			statusPillStageDone: "Этап готов",
			statusPillReview: "На проверке",
			statusPillDone: "Готово",
			statusPillReady: "К запуску",
			statusPillBacklog: "Входящие",
			continueAdoptBtn: "▶ Учесть чат →",
			continueStageBtn: "▶ Продолжить:"
		}
	};
	boardText.en = {
		...boardText.en,
		boardColumnsBtn: "⚙ Columns",
		boardColumnsTitle: "Board columns",
		boardColumnsScope: "View",
		boardColumnsScopeDefault: "Default view (all teams)",
		boardColumnsScopeTeam: "Team-specific view",
		boardColumnSystem: "System",
		boardColumnHiddenCount: "In hidden columns",
		boardColumnShowHidden: "show",
		boardColumnsHiddenHint: "Cards in hidden columns are kept, never deleted. Showing the columns reveals them.",
		boardColumnsReset: "Reset to default",
		boardColumnsPresetAll: "All columns",
		boardColumnsPresetKanban: "Kanban focus",
		boardColumnsPresetCompact: "Compact control",
		boardColumnsCustomTitle: "Custom title",
		boardColumnsDragHint: "Drag a column header to reorder. Cards in hidden columns are kept, not deleted.",
		boardColumnUp: "Move column up",
		boardColumnDown: "Move column down"
	};
	boardText.ru = {
		...boardText.ru,
		boardColumnsBtn: "⚙ Колонки",
		boardColumnsTitle: "Колонки доски",
		boardColumnsScope: "Вид",
		boardColumnsScopeDefault: "Общий вид (все команды)",
		boardColumnsScopeTeam: "Вид для этой команды",
		boardColumnSystem: "Системная",
		boardColumnHiddenCount: "В скрытых колонках",
		boardColumnShowHidden: "показать",
		boardColumnsHiddenHint: "Карточки в скрытых колонках сохраняются, а не удаляются. Показ колонок возвращает их на доску.",
		boardColumnsReset: "Сбросить по умолчанию",
		boardColumnsPresetAll: "Все колонки",
		boardColumnsPresetKanban: "Фокус на ролевом канбане",
		boardColumnsPresetCompact: "Компактный контроль",
		boardColumnsCustomTitle: "Своё название",
		boardColumnsDragHint: "Перетащите заголовок колонки, чтобы изменить порядок. Карточки в скрытых колонках сохраняются, а не удаляются.",
		boardColumnUp: "Переместить колонку выше",
		boardColumnDown: "Переместить колонку ниже",
		boardArchiveBtn: "Архив",
		boardArchiveDaysLabel: "Убирать «Готово»/«Блок» с доски через",
		boardArchiveDaysSuffix: "дн. (0 — не убирать)",
		boardArchiveDaysHint: "Карточки уходят в архив: история сохраняется, возврат кнопкой в «Архиве».",
		boardRestoreBtn: "↩ Вернуть на доску",
		boardArchivedBadge: "🗄 В архиве",
		boardTimeNow: "сейчас",
		boardTimeMinutes: "мин",
		boardTimeHours: "ч",
		boardTimeDays: "дн"
	};
	boardText.en = {
		...boardText.en,
		boardArchiveBtn: "Archive",
		boardArchiveDaysLabel: "Archive done/blocked cards after",
		boardArchiveDaysSuffix: "days (0 — keep forever)",
		boardArchiveDaysHint: "Cards move to the archive: history is kept, restore from the Archive view.",
		boardRestoreBtn: "↩ Restore to board",
		boardArchivedBadge: "🗄 Archived",
		boardArchiveCardBtn: "🗄 Archive",
		boardArchiveCardTitle: "Move card off the board to Archive (restorable)",
		boardDeleteCardBtn: "🗑 Delete",
		boardDeleteCardTitle: "Permanently delete this card and its run history",
		boardDeleteCardConfirm: "Permanently delete this task and all its run history? This cannot be undone.",
		boardTimeNow: "now",
		boardTimeMinutes: "m",
		boardTimeHours: "h",
		boardTimeDays: "d",
		boardNoTasksYet: "No tasks yet. Click \"New task\" above or send a task from chat.",
		priorityLabel: "Priority",
		cwdBusyHint: "Folder is busy with another write task — enable Git worktree or wait until it finishes.",
		recoveryCardHint: "Interrupted run requires recovery — open to resume or stop and free folder.",
		quickAddPlaceholder: "Quick add to Inbox…",
		quickAddSubmit: "Add",
		acceptCardBtn: "✓ Accept result",
		acceptCardTitle: "Accept execution result and move to Done",
		boardBulkArchiveDone: "Archive Done",
		boardClearArchiveBtn: "Clear archive",
		boardClearArchiveConfirm: "Permanently delete all archived cards and their run history? This cannot be undone.",
		cancelItemBtn: "Cancel task",
		cancelItemTitle: "Cancel active run or move task to Blocked",
		cancelItemConfirm: "Cancel this task? Active execution will be stopped and the task moved to Blocked.",
		boardSortLabel: "Sort",
		boardSortTime: "By time",
		boardSortPriority: "By priority",
		boardSortActivity: "By activity",
		boardResetFilters: "Reset filters",
		boardCompactBtn: "Compact",
		colAutoStart: "▶ Auto-start",
		archiveInspectBtn: "Open history",
		undoArchiveBanner: "Archived:",
		undoBtn: "Undo",
		confirmTitle: "Confirm action"
	};
	boardText.ru = {
		...boardText.ru,
		boardArchiveCardBtn: "🗄 В архив",
		boardArchiveCardTitle: "Убрать карточку с доски в архив (можно вернуть)",
		boardDeleteCardBtn: "🗑 Удалить",
		boardDeleteCardTitle: "Удалить карточку и всю её историю запусков навсегда",
		boardDeleteCardConfirm: "Удалить задачу и всю её историю запусков навсегда? Это действие нельзя отменить.",
		boardNoTasksYet: "Задач пока нет. Нажмите «Новая задача» выше или отправьте задачу из чата.",
		priorityLabel: "Приоритет",
		cwdBusyHint: "Папка занята другой пишущей задачей — включите Git-ветку (worktree) или дождитесь завершения.",
		recoveryCardHint: "Запуск прерван и требует восстановления — откройте карточку, чтобы продолжить или остановить.",
		quickAddPlaceholder: "Быстро добавить задачу во «Входящие»…",
		quickAddSubmit: "Добавить",
		acceptCardBtn: "✓ Принять результат",
		acceptCardTitle: "Принять результат выполнения и перенести в Готово",
		boardBulkArchiveDone: "В архив готовые",
		boardClearArchiveBtn: "Очистить архив",
		boardClearArchiveConfirm: "Удалить все архивные карточки и их историю навсегда? Это действие нельзя отменить.",
		cancelItemBtn: "Отменить задачу",
		cancelItemTitle: "Остановить активный запуск или перенести задачу в Заблокировано",
		cancelItemConfirm: "Отменить задачу? Активный запуск будет остановлен, а карточка перенесена в «Блок».",
		boardSortLabel: "Сортировка",
		boardSortTime: "По времени",
		boardSortPriority: "По приоритету",
		boardSortActivity: "По активности",
		boardResetFilters: "Сбросить фильтры",
		boardCompactBtn: "Компактно",
		colAutoStart: "▶ Автозапуск",
		archiveInspectBtn: "Открыть историю",
		undoArchiveBanner: "Убрано в архив:",
		undoBtn: "Отменить",
		confirmTitle: "Подтверждение"
	};
	/** Time the card entered its current column; drives card labels, within-column sorting and the archive sweep. */
	function cardTimeOf(item) {
		const value = item?.statusChangedAt ?? item?.updatedAt ?? item?.createdAt;
		return Number.isFinite(value) ? value : 0;
	}
	/** Compact relative age: "now", "7 m", "3 h", "12 d", then a locale date for older cards. */
	function relativeBoardTime(at, label) {
		const diff = Math.max(0, Date.now() - at);
		if (diff < 6e4) return label("boardTimeNow", "now");
		if (diff < 36e5) return `${Math.floor(diff / 6e4)} ${label("boardTimeMinutes", "m")}`;
		if (diff < 864e5) return `${Math.floor(diff / 36e5)} ${label("boardTimeHours", "h")}`;
		if (diff < 30 * 864e5) return `${Math.floor(diff / 864e5)} ${label("boardTimeDays", "d")}`;
		try {
			return new Date(at).toLocaleDateString();
		} catch {
			return String(at);
		}
	}
	/** Merge a saved column order into the currently known columns: stale keys drop, new keys append in default order. */
	function mergeBoardColumnOrder(defaultColumns, columnOrder) {
		const base = [...defaultColumns];
		if (!Array.isArray(columnOrder) || columnOrder.length === 0) return base;
		const known = new Set(base);
		const ordered = [];
		for (const key of columnOrder) if (known.has(key) && !ordered.includes(key)) ordered.push(key);
		for (const key of base) if (!ordered.includes(key)) ordered.push(key);
		return ordered;
	}
	function isOpenableSessionId(id) {
		const sid = String(id ?? "").trim();
		return Boolean(sid && !sid.startsWith("team-studio-next-") && !sid.startsWith("team-studio-"));
	}
	function cardSessionId(item, run, waitingChat, activeChat) {
		if (isOpenableSessionId(waitingChat?.sessionId)) return waitingChat.sessionId;
		if (isOpenableSessionId(activeChat?.sessionId)) return activeChat.sessionId;
		const execSessions = Array.isArray(run?.executionSessions) ? run.executionSessions : [];
		for (let i = execSessions.length - 1; i >= 0; i -= 1) if (isOpenableSessionId(execSessions[i]?.sessionId)) return execSessions[i].sessionId;
		if (isOpenableSessionId(item?.roleSessions?.primary)) return item.roleSessions.primary;
		for (const sid of Object.values(item?.roleSessions ?? {}).reverse()) if (isOpenableSessionId(sid)) return sid;
		if (isOpenableSessionId(item?.lastChatTurn?.sessionId)) return item.lastChatTurn.sessionId;
		return "";
	}
	function category(item, run, hasPendingCommand = false, hasWaitingChat = false, hasActiveChat = false) {
		if (!item.activeRunId && ["backlog", "ready"].includes(item.status)) return "all";
		if (run?.status === "waiting_input" || hasPendingCommand || hasWaitingChat) return "awaiting";
		if (hasActiveChat) return "working";
		if ([
			"failed",
			"cancelled",
			"recovery_required"
		].includes(run?.status)) return "problems";
		if (run?.status === "paused") return "awaiting";
		if (["running", "pending"].includes(run?.status)) return "working";
		if (run?.status === "succeeded") return "results";
		if (item.status === "blocked") return "problems";
		if (item.status === "running") return "working";
		if (["review", "done"].includes(item.status)) return "results";
		return "all";
	}
	const BOARD_PREFS_KEY = "teamStudio.boardPrefs";
	function readBoardPrefs() {
		try {
			const raw = globalThis.window?.localStorage?.getItem(BOARD_PREFS_KEY);
			if (!raw) return {};
			const parsed = JSON.parse(raw);
			return parsed && typeof parsed === "object" ? parsed : {};
		} catch {
			return {};
		}
	}
	function writeBoardPrefs(next) {
		try {
			globalThis.window?.localStorage?.setItem(BOARD_PREFS_KEY, JSON.stringify(next));
		} catch {}
	}
	function formatDurationCompact(ms) {
		if (!Number.isFinite(ms) || ms < 0) return "";
		const totalSec = Math.round(ms / 1e3);
		if (totalSec < 1) return "<1s";
		if (totalSec < 60) return `${totalSec}s`;
		const mins = Math.floor(totalSec / 60);
		const secs = totalSec % 60;
		if (mins < 60) return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
		const hrs = Math.floor(mins / 60);
		const remMins = mins % 60;
		return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
	}
	/** Presentation only: action metadata is a hint, never authority or a grant. */
	function createTaskBoard({ React, h, t, status, humanError }) {
		const label = (key, fallback) => {
			const value = t(key);
			return value && value !== key ? value : fallback;
		};
		const reasonText = (reason) => label(`action_${reason}`, {
			metadata_unavailable: "Actions unavailable. Refresh the board.",
			stale_metadata: "This card changed. Refresh the board before moving it.",
			move_forbidden: "The server does not allow moving this card to this column.",
			action_forbidden: "This action is not currently available."
		}[reason] ?? String(reason || "This action is not currently available."));
		const errorText = (error) => humanError ? humanError(error) : error?.message || String(error);
		return function TaskBoard({ items = [], runs = [], teamRevisions = [], workflowRevisions = [], actionsByItem = {}, pendingCommandRunIds = [], waitingChatByItem = {}, activeChatByItem = {}, busy = false, boardLayouts = {}, boardSettings = {}, archivedCount: propArchivedCount, onMove, onStart, onContinue, onEdit, onClone, onInspect, onAccept, onUpgradeTeam, onOpenSession, onSaveLayout, onSaveSettings, onArchiveItem, onDeleteItem, onRestoreArchive, onArchiveChange, onQuickAdd, onBulkArchiveDone, onClearArchive, onCancelItem, onConfirm, undoArchiveInfo, onUndoArchive, selectedItemId }) {
			const initialPrefs = React.useRef(readBoardPrefs());
			const pending = React.useRef(/* @__PURE__ */ new Set());
			const drag = React.useRef(null);
			const pointerOrigin = React.useRef(null);
			const latest = React.useRef(null);
			const [draggedId, setDraggedId] = React.useState(null);
			const [pendingIds, setPendingIds] = React.useState([]);
			const [notice, setNotice] = React.useState("");
			const [filter, setFilter] = React.useState(FILTERS.includes(initialPrefs.current.filter) ? initialPrefs.current.filter : "all");
			const [query, setQuery] = React.useState("");
			const [teamFilter, setTeamFilter] = React.useState(typeof initialPrefs.current.teamFilter === "string" ? initialPrefs.current.teamFilter : "");
			const [showService, setShowService] = React.useState(Boolean(initialPrefs.current.showService));
			const [hideEmpty, setHideEmpty] = React.useState(initialPrefs.current.hideEmpty !== void 0 ? Boolean(initialPrefs.current.hideEmpty) : true);
			const [sort, setSort] = React.useState([
				"time",
				"priority",
				"activity"
			].includes(initialPrefs.current.sort) ? initialPrefs.current.sort : "time");
			const [compact, setCompact] = React.useState(Boolean(initialPrefs.current.compact));
			const [quickTitle, setQuickTitle] = React.useState("");
			const [quickBusy, setQuickBusy] = React.useState(false);
			const [showLayoutPanel, setShowLayoutPanel] = React.useState(false);
			const [draggedColumn, setDraggedColumn] = React.useState(null);
			const [customTitleDraft, setCustomTitleDraft] = React.useState({});
			const [showArchive, setShowArchive] = React.useState(false);
			const [archiveDaysDraft, setArchiveDaysDraft] = React.useState("");
			const skipBlurCommit = React.useRef(/* @__PURE__ */ new Set());
			const columnDrag = React.useRef(null);
			React.useEffect?.(() => {
				writeBoardPrefs({
					filter,
					teamFilter,
					showService,
					hideEmpty,
					sort,
					compact
				});
			}, [
				filter,
				teamFilter,
				showService,
				hideEmpty,
				sort,
				compact
			]);
			async function askConfirm(message, title = label("confirmTitle", boardText.en.confirmTitle)) {
				if (typeof onConfirm === "function") return Boolean(await onConfirm({
					title,
					message
				}));
				const fn = typeof window !== "undefined" && typeof window?.confirm === "function" ? window.confirm : typeof globalThis.window?.confirm === "function" ? globalThis.window.confirm : null;
				return fn ? Boolean(fn(message)) : false;
			}
			const fireConfirm = (fn) => () => {
				const p = fn();
				if ((typeof document === "undefined" || typeof document?.createElement !== "function") && (typeof window !== "undefined" ? typeof window?.confirm === "function" : typeof globalThis.window?.confirm === "function")) return p;
			};
			const runFor = (item) => runs.find((run) => run.id === (item.activeRunId ?? item.history?.at(-1)));
			const teamFor = (item) => teamRevisions.find((team) => team.id === item.teamRevisionId);
			const teamName = (item) => teamFor(item)?.team?.name || runFor(item)?.snapshot?.team?.name || (!item.teamRevisionId ? label("awaitingTeam", boardText.en.awaitingTeam) : label("unnamedTeam", "Unnamed team"));
			const historicalService = (item) => SERVICE_PREFIX.test(item.title ?? "") && !item.activeRunId && [
				"review",
				"done",
				"blocked"
			].includes(item.status) && [
				"succeeded",
				"failed",
				"cancelled"
			].includes(runFor(item)?.status);
			const serviceCount = items.filter(historicalService).length;
			const search = query.trim().toLocaleLowerCase();
			const archivedCount = Number.isInteger(propArchivedCount) ? Math.max(propArchivedCount, items.filter((item) => item.archivedAt).length) : items.filter((item) => item.archivedAt).length;
			const effectiveShowArchive = showArchive && archivedCount > 0;
			const scope = items.filter((item) => {
				if (!(effectiveShowArchive ? Boolean(item.archivedAt) : !item.archivedAt)) return false;
				if (!showService && historicalService(item)) return false;
				if (teamFilter && (teamFilter === "__unassigned__" ? Boolean(item.teamRevisionId) : item.teamRevisionId !== teamFilter)) return false;
				if (!search) return true;
				const run = runFor(item);
				const tRev = teamFor(item);
				const colId = typeof item.status === "string" && item.status.startsWith("col:") ? item.status.slice(4) : "";
				const colMeta = colId ? (tRev?.team?.kanbanColumns ?? []).find((c) => c.id === colId) : null;
				const colRoleObj = colMeta ? colMeta.role === "lead" ? tRev?.team?.coordinator : (tRev?.team?.roles ?? []).find((r) => r.name === colMeta.role) : null;
				const wfRev = item.workflowRevisionId ? workflowRevisions.find((w) => w.id === item.workflowRevisionId) : null;
				return [
					item.id,
					item.title,
					item.description,
					item.criteria,
					item.cwd,
					teamName(item),
					colMeta?.role,
					colRoleObj?.title,
					run?.git?.branch,
					item.worktreeState?.branch,
					item.git?.branch,
					wfRev?.workflow?.name
				].filter(Boolean).join(" ").toLocaleLowerCase().includes(search);
			});
			const groups = new Map(scope.map((item) => {
				const run = runFor(item);
				return [item.id, category(item, run, Boolean(run && pendingCommandRunIds.includes(run.id)), Boolean(waitingChatByItem?.[item.id]), Boolean(activeChatByItem?.[item.id]))];
			}));
			const visible = scope.filter((item) => filter === "all" || groups.get(item.id) === filter);
			const doneCount = items.filter((item) => !item.archivedAt && !item.activeRunId && item.status === "done").length;
			const teamsMap = new Map(items.map((item) => [item.teamRevisionId || "__unassigned__", teamName(item)]));
			const latestByDraft = /* @__PURE__ */ new Map();
			for (const rev of teamRevisions) {
				if (!rev?.id) continue;
				const key = rev.draftId || rev.id;
				const prev = latestByDraft.get(key);
				if (!prev || Number(rev.revision ?? 0) > Number(prev.revision ?? 0)) latestByDraft.set(key, rev);
			}
			for (const rev of latestByDraft.values()) if (!teamsMap.has(rev.id)) teamsMap.set(rev.id, rev.team?.name || rev.id);
			const teams = [...teamsMap.entries()];
			const teamGroups = [];
			{
				const byDraft = /* @__PURE__ */ new Map();
				for (const [id, name] of teams) {
					if (id === "__unassigned__") continue;
					const rev = teamRevisions.find((r) => r.id === id);
					const draftKey = rev?.draftId || id;
					const groupLabel = rev?.team?.name || name;
					if (!byDraft.has(draftKey)) byDraft.set(draftKey, {
						key: draftKey,
						label: groupLabel,
						options: []
					});
					byDraft.get(draftKey).options.push({
						id,
						label: rev ? `${rev.team?.name || name} · v${rev.revision}` : name,
						rev: Number(rev?.revision ?? 0)
					});
				}
				for (const grp of byDraft.values()) {
					grp.options.sort((a, b) => b.rev - a.rev);
					teamGroups.push(grp);
				}
			}
			const filteredTeamRev = teamFilter && teamFilter !== "__unassigned__" ? teamRevisions.find((r) => r.id === teamFilter) : null;
			const colMap = /* @__PURE__ */ new Map();
			const teamsToCollect = [];
			const seenTeamKeys = /* @__PURE__ */ new Set();
			const pushTeamForCols = (rev, teamObj) => {
				if (!teamObj || !Array.isArray(teamObj.kanbanColumns) || teamObj.kanbanColumns.length === 0) return;
				const scopeKey = rev?.draftId || rev?.id || teamObj.name || "team";
				if (seenTeamKeys.has(scopeKey)) return;
				seenTeamKeys.add(scopeKey);
				teamsToCollect.push({
					scopeKey,
					teamName: teamObj.name || "",
					teamObj
				});
			};
			if (filteredTeamRev) pushTeamForCols(filteredTeamRev, filteredTeamRev.team);
			else {
				for (const rev of latestByDraft.values()) pushTeamForCols(rev, rev.team);
				for (const item of scope) {
					const tRev = teamFor(item);
					if (tRev) pushTeamForCols(tRev, tRev.team);
				}
			}
			const colIdOwners = /* @__PURE__ */ new Map();
			for (const entry of teamsToCollect) for (const col of entry.teamObj.kanbanColumns) {
				if (!colIdOwners.has(col.id)) colIdOwners.set(col.id, /* @__PURE__ */ new Set());
				colIdOwners.get(col.id).add(entry.scopeKey);
			}
			for (const entry of teamsToCollect) {
				const { scopeKey, teamName: tLabel, teamObj } = entry;
				for (const col of teamObj.kanbanColumns) {
					const colliding = !filteredTeamRev && (colIdOwners.get(col.id)?.size ?? 0) > 1;
					const key = colliding ? `col:${scopeKey}:${col.id}` : `col:${col.id}`;
					if (!colMap.has(key)) {
						const roleObj = col.role === "lead" ? teamObj.coordinator : (teamObj.roles ?? []).find((r) => r.name === col.role);
						colMap.set(key, {
							key,
							apiStatus: `col:${col.id}`,
							...colliding ? {
								scopedTeamKey: scopeKey,
								teamName: tLabel
							} : {},
							...col,
							roleTitle: roleObj?.title || ""
						});
					}
				}
			}
			for (const item of scope) if (typeof item.status === "string" && item.status.startsWith("col:")) {
				const tRev = teamFor(item);
				const tKey = tRev?.draftId || tRev?.id || "";
				const cid = item.status.slice(4);
				const scopedKey = tKey && colMap.has(`col:${tKey}:${cid}`) ? `col:${tKey}:${cid}` : item.status;
				if (!colMap.has(scopedKey)) {
					const snapTeam = tRev?.team ?? runFor(item)?.snapshot?.team;
					const found = (snapTeam?.kanbanColumns ?? []).find((c) => `col:${c.id}` === item.status);
					if (found) {
						const roleObj = found.role === "lead" ? snapTeam.coordinator : (snapTeam.roles ?? []).find((r) => r.name === found.role);
						colMap.set(scopedKey, {
							key: scopedKey,
							apiStatus: item.status,
							...found,
							roleTitle: roleObj?.title || ""
						});
					} else colMap.set(scopedKey, {
						key: scopedKey,
						apiStatus: item.status,
						id: cid,
						title: cid,
						role: ""
					});
				}
			}
			const apiStatusForColumn = (colKey) => colMap.get(colKey)?.apiStatus ?? colKey;
			const defaultColumns = colMap.size > 0 ? [
				"backlog",
				"ready",
				...colMap.keys(),
				"running",
				"review",
				"done",
				"blocked"
			] : COLUMNS;
			const layoutScope = filteredTeamRev?.draftId ? `team:${filteredTeamRev.draftId}` : "default";
			const defaultLayout = boardLayouts?.default ?? null;
			const scopeLayout = layoutScope === "default" ? null : boardLayouts?.[layoutScope] ?? null;
			const layoutColumnOrder = scopeLayout?.columnOrder ?? defaultLayout?.columnOrder;
			const layoutHiddenColumns = scopeLayout?.hiddenColumns ?? defaultLayout?.hiddenColumns;
			const layoutCustomTitles = {
				...defaultLayout?.customTitles ?? {},
				...scopeLayout?.customTitles ?? {}
			};
			const layoutHideEmpty = scopeLayout?.hideEmpty ?? defaultLayout?.hideEmpty;
			const canEditLayout = typeof onSaveLayout === "function" && !busy;
			const allColumns = mergeBoardColumnOrder(defaultColumns, layoutColumnOrder);
			const hiddenSet = new Set((Array.isArray(layoutHiddenColumns) ? layoutHiddenColumns : []).filter((key) => allColumns.includes(key)));
			const effectiveHideEmpty = typeof layoutHideEmpty === "boolean" ? layoutHideEmpty : hideEmpty;
			const columnTitle = (colKey, fallbackTeam) => {
				const custom = layoutCustomTitles[colKey];
				if (typeof custom === "string" && custom.trim()) return custom;
				if (typeof colKey === "string" && colKey.startsWith("col:")) {
					const colEntry = colMap.get(colKey);
					const cid = colEntry?.id || colKey.slice(4);
					const base = (fallbackTeam?.kanbanColumns ?? []).find((c) => c.id === cid)?.title || colEntry?.title || cid;
					return !fallbackTeam && colEntry?.teamName ? `${base} (${colEntry.teamName})` : base;
				}
				return status(colKey);
			};
			const displayColumnFor = (item) => {
				if (typeof item.status === "string" && item.status.startsWith("col:")) {
					const tRev = teamFor(item);
					const tKey = tRev?.draftId || tRev?.id || "";
					const cid = item.status.slice(4);
					if (tKey && colMap.has(`col:${tKey}:${cid}`)) return `col:${tKey}:${cid}`;
					return item.status;
				}
				const run = runFor(item);
				const hasActiveChat = Boolean(activeChatByItem?.[item.id]);
				if (item.status === "running" && !hasActiveChat && run?.status === "recovery_required") return "blocked";
				if (item.status === "blocked" && hasActiveChat) return "running";
				return item.status;
			};
			const hiddenCardCount = visible.filter((item) => hiddenSet.has(displayColumnFor(item))).length;
			const currentLayoutData = () => ({
				columnOrder: [...allColumns],
				hiddenColumns: [...hiddenSet],
				customTitles: { ...layoutCustomTitles },
				hideEmpty: effectiveHideEmpty
			});
			async function persistLayout(next) {
				if (typeof onSaveLayout !== "function") return;
				let payload = null;
				if (next !== null && next !== void 0) {
					const clean = {};
					if (Array.isArray(next.columnOrder) && next.columnOrder.length) clean.columnOrder = [...new Set(next.columnOrder)];
					if (Array.isArray(next.hiddenColumns) && (next.hiddenColumns.length > 0 || layoutScope !== "default")) clean.hiddenColumns = [...new Set(next.hiddenColumns)];
					const titles = Object.fromEntries(Object.entries(next.customTitles ?? {}).filter(([, value]) => typeof value === "string" && value.trim()).map(([key, value]) => [key, value.trim().slice(0, 60)]));
					if (Object.keys(titles).length) clean.customTitles = titles;
					if (typeof next.hideEmpty === "boolean") clean.hideEmpty = next.hideEmpty;
					payload = Object.keys(clean).length ? clean : null;
				}
				const expectedRevision = (layoutScope === "default" ? defaultLayout : scopeLayout)?.revision;
				try {
					await onSaveLayout({
						scope: layoutScope,
						layout: payload,
						...expectedRevision !== void 0 ? { expectedRevision } : {}
					});
				} catch (error) {
					setNotice(errorText(error));
				}
			}
			async function reorderColumn(dragged, target) {
				if (!canEditLayout || dragged === target) return;
				const order = allColumns.filter((column) => column !== dragged);
				const index = order.indexOf(target);
				order.splice(index < 0 ? order.length : index, 0, dragged);
				await persistLayout({
					...currentLayoutData(),
					columnOrder: order
				});
			}
			function beginColumnDrag(event, column) {
				if (!canEditLayout || !event.dataTransfer) {
					event.preventDefault?.();
					return;
				}
				event.stopPropagation?.();
				columnDrag.current = column;
				setDraggedColumn(column);
				setNotice("");
				event.dataTransfer.clearData();
				event.dataTransfer.setData(COLUMN_MIME, JSON.stringify({ column }));
				event.dataTransfer.effectAllowed = "move";
			}
			function stopColumnDrag() {
				columnDrag.current = null;
				setDraggedColumn(null);
			}
			function columnInternalPayload(event) {
				const transfer = event.dataTransfer;
				if (!columnDrag.current || !transfer || transfer.files?.length || !Array.from(transfer.types ?? []).includes(COLUMN_MIME)) return null;
				return columnDrag.current;
			}
			const columns = allColumns.filter((column) => !hiddenSet.has(column)).filter((column) => {
				const unhiddenByTeamScope = layoutScope !== "default" && Array.isArray(defaultLayout?.hiddenColumns) && defaultLayout.hiddenColumns.includes(column) && Array.isArray(scopeLayout?.hiddenColumns) && !scopeLayout.hiddenColumns.includes(column);
				if (!effectiveHideEmpty || draggedId || unhiddenByTeamScope) return true;
				if (visible.some((item) => displayColumnFor(item) === column)) return true;
				return column === "backlog" && !effectiveShowArchive;
			});
			latest.current = {
				items,
				actionsByItem,
				busy,
				onMove
			};
			function metadata(item, source = actionsByItem) {
				const value = source?.[item.id];
				if (!value) return { reason: "metadata_unavailable" };
				if (!Number.isSafeInteger(item.revision) || value.expectedRevision !== item.revision) return { reason: "stale_metadata" };
				return { value };
			}
			function targets(item, source = actionsByItem) {
				const { value } = metadata(item, source);
				if (value?.move?.allowed !== true || !Array.isArray(value.move.targets)) return [];
				const itemCol = displayColumnFor(item);
				const itemTeamKey = teamFor(item)?.draftId || teamFor(item)?.id || "";
				const rawTargets = new Set(value.move.targets);
				return allColumns.filter((colKey) => {
					if (colKey === itemCol || colKey === item.status) return false;
					const meta = colMap.get(colKey);
					if (meta?.scopedTeamKey && itemTeamKey && meta.scopedTeamKey !== itemTeamKey) return false;
					return rawTargets.has(apiStatusForColumn(colKey));
				});
			}
			function stopDrag() {
				drag.current = null;
				pointerOrigin.current = null;
				setDraggedId(null);
			}
			async function move(binding, target) {
				const current = latest.current;
				if (pending.current.has(binding.id) || current.busy) return;
				const item = current.items.find((value) => value.id === binding.id);
				if (!item || item.revision !== binding.expectedRevision) {
					setNotice(reasonText("stale_metadata"));
					return;
				}
				const meta = metadata(item, current.actionsByItem);
				const apiTarget = apiStatusForColumn(target);
				const rawAllowed = meta.value?.move?.allowed === true && Array.isArray(meta.value?.move?.targets) ? meta.value.move.targets : [];
				if (!targets(item, current.actionsByItem).includes(target) && !rawAllowed.includes(apiTarget) || typeof current.onMove !== "function") {
					setNotice(reasonText(meta.reason || meta.value?.move?.reason || "move_forbidden"));
					return;
				}
				pending.current.add(item.id);
				setPendingIds([...pending.current]);
				setNotice("");
				try {
					await current.onMove({
						id: item.id,
						expectedRevision: binding.expectedRevision,
						status: apiTarget
					});
					setNotice(label("cardMoved", "Card moved."));
				} catch (error) {
					setNotice(errorText(error));
				} finally {
					pending.current.delete(item.id);
					setPendingIds([...pending.current]);
				}
			}
			function internalPayload(event) {
				const transfer = event.dataTransfer;
				if (!drag.current || !transfer || transfer.files?.length || !Array.from(transfer.types ?? []).includes(MIME)) return null;
				try {
					const value = JSON.parse(transfer.getData(MIME));
					return value.id === drag.current.id && value.expectedRevision === drag.current.expectedRevision ? drag.current : null;
				} catch {
					return null;
				}
			}
			const dragged = items.find((item) => item.id === draggedId);
			const allowedColumns = dragged && !busy && !pending.current.has(dragged.id) ? targets(dragged) : [];
			function card(item) {
				if (item.archivedAt) {
					const time = cardTimeOf(item);
					return h("article", {
						key: item.id,
						className: "task-card task-card--archived",
						"data-item-id": item.id,
						"data-archived": "true",
						"aria-busy": pendingIds.includes(item.id)
					}, h("div", { className: "task-card-head" }, h("div", { className: "task-card-head-left" }, h("span", { className: "task-status-pill" }, label("boardArchivedBadge", boardText.en.boardArchivedBadge)))), h("h3", null, item.title), h("div", { className: "task-card-summary" }, h("span", { className: "task-card-team" }, teamName(item)), h("span", {
						className: "badge",
						"data-card-time": String(time),
						title: new Date(time).toLocaleString()
					}, `🕒 ${relativeBoardTime(time, label)}`)), h("div", { className: "row task-card-actions" }, typeof onInspect === "function" && h("button", {
						type: "button",
						disabled: busy || pendingIds.includes(item.id),
						"data-archive-inspect": item.id,
						onClick: () => onInspect(item, runFor(item))
					}, label("archiveInspectBtn", boardText.en.archiveInspectBtn)), typeof onRestoreArchive === "function" && h("button", {
						type: "button",
						disabled: busy || pendingIds.includes(item.id),
						"data-restore-archive": item.id,
						onClick: () => onRestoreArchive(item)
					}, label("boardRestoreBtn", boardText.en.boardRestoreBtn)), typeof onDeleteItem === "function" && h("button", {
						type: "button",
						className: "danger",
						disabled: busy || pendingIds.includes(item.id),
						"data-delete-item": item.id,
						title: label("boardDeleteCardTitle", boardText.en.boardDeleteCardTitle),
						onClick: fireConfirm(async () => {
							if (await askConfirm(label("boardDeleteCardConfirm", boardText.en.boardDeleteCardConfirm), label("boardDeleteCardBtn", boardText.en.boardDeleteCardBtn))) return onDeleteItem(item);
						})
					}, label("boardDeleteCardBtn", boardText.en.boardDeleteCardBtn))));
				}
				const meta = metadata(item);
				const allowed = targets(item);
				const locked = busy || pendingIds.includes(item.id);
				const moveReason = reasonText(meta.reason || meta.value?.move?.reason || "move_forbidden");
				const canMove = !locked && allowed.length > 0 && typeof onMove === "function";
				const runId = item.activeRunId ?? item.history?.at(-1);
				const run = runs.find((value) => value.id === runId);
				const team = teamRevisions.find((value) => value.id === item.teamRevisionId);
				const latestTeamForDraft = team?.draftId ? teamRevisions.filter((value) => value.draftId === team.draftId).sort((a, b) => Number(b.revision ?? 0) - Number(a.revision ?? 0))[0] : null;
				const canUpgradeTeam = Boolean(!locked && !item.activeRunId && meta.value?.edit?.allowed === true && latestTeamForDraft && Number(latestTeamForDraft.revision) > Number(team?.revision ?? 0) && typeof onUpgradeTeam === "function");
				const workflowRev = item.workflowRevisionId ? workflowRevisions.find((value) => value.id === item.workflowRevisionId) : null;
				const binding = {
					id: item.id,
					expectedRevision: item.revision
				};
				const waitingChat = waitingChatByItem?.[item.id] ?? null;
				const activeChat = activeChatByItem?.[item.id] ?? null;
				const sessionId = cardSessionId(item, run, waitingChat, activeChat);
				const hasPendingCommand = Boolean(run && pendingCommandRunIds.includes(run.id));
				const awaiting = run?.status === "waiting_input" || hasPendingCommand || Boolean(waitingChat);
				const awaitingPlan = run?.status === "waiting_input" && Object.values(run.nodes ?? {}).some((node) => node?.waitingInput?.kind === "team-plan");
				const isRuLocale = label("lead", "Coordinator") === "Координатор";
				const currentStages = (run?.snapshot?.workflow?.nodes ?? []).filter((node) => ["running", "waiting_input"].includes(run?.nodes?.[node.id]?.status)).map((node) => localizedStageTitle({
					id: node.id,
					title: node.label
				}, isRuLocale)).filter(Boolean);
				const rawError = run?.error ? String(run.error) : "";
				const readableError = (rawError ? String(errorText(new Error(rawError))).split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? "" : "").slice(0, 180);
				const runError = readableError && !/^[A-Z][A-Z_0-9]+(?::|$)/.test(readableError) ? readableError : rawError ? label("boardRunError", boardText.en.boardRunError) : "";
				const historical = !team && run?.snapshot?.team?.name;
				const isColStatus = typeof item.status === "string" && item.status.startsWith("col:");
				const currentColMeta = isColStatus ? (team?.team?.kanbanColumns ?? []).find((c) => `col:${c.id}` === item.status) ?? colMap.get(item.status) ?? null : null;
				const runMatchesCurrentCol = Boolean(run && (!isColStatus || run.snapshot?.workflow?.nodes?.some((n) => n.type === "role" && n.config?.columnId === item.status.slice(4))));
				const redundantRunStatus = !item.activeRunId && run?.status === "succeeded" && ["review", "done"].includes(item.status);
				const inspectLabel = awaitingPlan ? label("reviewTeamPlan", "Review team plan") : awaiting ? label("awaitingYou", "Awaiting you — inspect") : item.status === "review" || runMatchesCurrentCol && run?.status === "succeeded" ? label("inspectResult", boardText.en.inspectResult) : label("inspectExecution", boardText.en.inspectExecution);
				const shouldInspect = isColStatus ? Boolean(run && (item.activeRunId || runMatchesCurrentCol)) : !!runId && (item.activeRunId || !["backlog", "ready"].includes(item.status) || meta.value?.start?.allowed !== true);
				const inspectButton = (primary = false) => h("button", {
					type: "button",
					disabled: locked || !onInspect,
					className: primary ? "primary task-card-primary" : void 0,
					"data-task-inspect": item.id,
					"aria-pressed": selectedItemId === item.id,
					onClick: () => {
						if (!locked && onInspect) onInspect(item, run);
					}
				}, inspectLabel);
				const openSessionButton = () => sessionId && typeof onOpenSession === "function" ? h("button", {
					type: "button",
					className: "tsn-card-chip-btn",
					"data-open-session": sessionId,
					title: waitingChat?.question || waitingChat?.tool || "",
					onClick: () => onOpenSession(sessionId)
				}, waitingChat ? label("openWaitingChatBtn", boardText.en.openWaitingChatBtn) : label("openChatBtn", boardText.en.openChatBtn)) : null;
				const cloneButton = () => typeof onClone === "function" ? h("button", {
					type: "button",
					disabled: locked,
					className: "tsn-card-chip-btn",
					"data-clone-item": item.id,
					title: label("cloneCardTitle", boardText.en.cloneCardTitle),
					onClick: () => {
						if (!locked) onClone(item);
					}
				}, label("cloneCardBtn", boardText.en.cloneCardBtn)) : null;
				const colLabel = columnTitle(item.status, team?.team ?? run?.snapshot?.team);
				let cardTone = "idle";
				let statusPillText = `📥 ${label("statusPillBacklog", boardText.en.statusPillBacklog)}`;
				if (awaiting || run?.status === "paused") {
					cardTone = "awaiting";
					statusPillText = `⏸ ${label("statusPillAwaiting", boardText.en.statusPillAwaiting)}`;
				} else if (Boolean(activeChat)) {
					cardTone = "running";
					statusPillText = `● ${isColStatus ? `${colLabel} · ${label("statusPillChatRunning", boardText.en.statusPillChatRunning)}` : label("statusPillChatRunning", boardText.en.statusPillChatRunning)}`;
				} else if (run?.status === "recovery_required") {
					cardTone = "problem";
					statusPillText = `✕ ${isColStatus ? `${colLabel} · ${label("statusPillProblem", boardText.en.statusPillProblem)}` : label("statusPillProblem", boardText.en.statusPillProblem)}`;
				} else if (Boolean(item.activeRunId) || ["running", "pending"].includes(run?.status) || item.status === "running") {
					cardTone = "running";
					statusPillText = `● ${isColStatus ? `${colLabel} · ${label("statusPillRunning", boardText.en.statusPillRunning)}` : label("statusPillRunning", boardText.en.statusPillRunning)}`;
				} else if (item.status === "blocked" || Boolean(runError) && !["backlog", "ready"].includes(item.status)) {
					cardTone = "problem";
					statusPillText = `✕ ${isColStatus ? `${colLabel} · ${label("statusPillProblem", boardText.en.statusPillProblem)}` : label("statusPillProblem", boardText.en.statusPillProblem)}`;
				} else if (isColStatus && runMatchesCurrentCol && run?.status === "succeeded") {
					cardTone = "ok";
					statusPillText = `✓ ${colLabel} · ${label("statusPillStageDone", boardText.en.statusPillStageDone)}`;
				} else if (item.status === "review") {
					cardTone = "review";
					statusPillText = `👁 ${label("statusPillReview", boardText.en.statusPillReview)}`;
				} else if (item.status === "done") {
					cardTone = "done";
					statusPillText = `✓ ${label("statusPillDone", boardText.en.statusPillDone)}`;
				} else if (isColStatus) {
					cardTone = "stage";
					statusPillText = `📍 ${colLabel}`;
				} else if (item.status === "ready") {
					cardTone = "stage";
					statusPillText = `▶ ${label("statusPillReady", boardText.en.statusPillReady)}`;
				}
				function action(name, callback, primary = false) {
					const enabled = !locked && meta.value?.[name]?.allowed === true && typeof callback === "function";
					const explanation = enabled ? "" : reasonText(meta.reason || meta.value?.[name]?.reason || "action_forbidden");
					return h("button", {
						type: "button",
						disabled: !enabled,
						title: explanation,
						className: primary ? "primary task-card-primary" : void 0,
						onClick: () => enabled && callback(item)
					}, label(name, name));
				}
				function beginDrag(event, fromHandle = false) {
					const control = (pointerOrigin.current ?? event.target)?.closest?.("button,input,select,textarea,a,summary,label,[role=\"button\"],[contenteditable=\"true\"]");
					if (!canMove || pending.current.has(item.id) || latest.current.busy || !event.dataTransfer || !fromHandle && control && !control.classList?.contains("task-drag-handle")) {
						event.preventDefault();
						return;
					}
					event.stopPropagation?.();
					drag.current = binding;
					setDraggedId(item.id);
					setNotice("");
					event.dataTransfer.clearData();
					event.dataTransfer.setData(MIME, JSON.stringify(binding));
					event.dataTransfer.effectAllowed = "move";
				}
				return h("article", {
					key: item.id,
					draggable: canMove,
					onPointerDown: (event) => {
						pointerOrigin.current = event.target;
					},
					onDragStart: (event) => beginDrag(event),
					onDragEnd: stopDrag,
					onKeyDown: (event) => {
						if (event.key === "Escape") stopDrag();
					},
					className: `task-card task-card--tone-${cardTone}${selectedItemId === item.id ? " task-card--selected" : ""}${pendingIds.includes(item.id) ? " task-card--pending" : ""}`,
					"data-item-id": item.id,
					"aria-busy": pendingIds.includes(item.id)
				}, h("div", { className: "task-card-head" }, h("div", { className: "task-card-head-left" }, h("span", {
					className: `task-status-pill is-${cardTone}`,
					"data-card-status": cardTone
				}, statusPillText), currentColMeta?.role && h("span", { className: "badge badge-info task-role-chip" }, `👤 ${currentColMeta.roleTitle || currentColMeta.role}`)), h("button", {
					type: "button",
					className: "task-drag-handle",
					draggable: canMove,
					disabled: !canMove,
					title: canMove ? label("dragCardHelp", "Drag to an allowed column, or use the Move menu.") : moveReason,
					"aria-label": `${label("dragCard", "Drag card")}: ${item.title}`,
					onDragStart: (event) => beginDrag(event, true),
					onDragEnd: stopDrag
				}, "⠿")), h("h3", null, item.title), h("div", { className: "task-card-summary" }, h("span", { className: "task-card-team" }, team ? `${team.team?.name || label("unnamedTeam", "Unnamed team")} · ${label("publishedRevision", "Published v")}${team.revision}` : historical ? `${historical} · ${label("historicalVersion", boardText.en.historicalVersion)}` : !item.teamRevisionId ? item.pendingTeamDraftId ? label("awaitingTeamPublish", boardText.en.awaitingTeamPublish) : label("awaitingTeam", boardText.en.awaitingTeam) : label("teamUnavailable", "Published team unavailable")), item.workflowRevisionId && !isColStatus && h("span", {
					className: "badge",
					"data-card-workflow": item.workflowRevisionId
				}, `${label("boardScenario", boardText.en.boardScenario)}: ${localizedPipelineName(workflowRev ?? {
					id: item.workflowRevisionId,
					name: run?.snapshot?.workflow?.name
				}, isRuLocale) || run?.snapshot?.workflow?.name || item.workflowRevisionId}`), (run?.git?.branch || item.worktreeState?.branch || item.git?.enabled) && h("span", {
					className: "badge badge-ok",
					"data-card-git-branch": run?.git?.branch || item.worktreeState?.branch || item.git?.branch || "worktree",
					title: (() => {
						const br = run?.git?.branch || item.worktreeState?.branch || item.git?.branch || "worktree";
						const repo = run?.git?.repoRoot || item.worktreeState?.repoRoot || item.git?.repoRoot || item.cwd || "";
						return repo ? `${br} · ${repo}` : br;
					})()
				}, h("span", { className: "tsn-truncate" }, `🌿 ${run?.git?.branch || item.worktreeState?.branch || item.git?.branch || "worktree"}`), Number(run?.git?.commitsAhead ?? item.worktreeState?.commitsAhead ?? 0) > 0 && h("span", { style: { flexShrink: 0 } }, `+${run?.git?.commitsAhead ?? item.worktreeState?.commitsAhead}`)), h("span", { className: "badge" }, `${label("priorityLabel", boardText.en.priorityLabel)}: ${item.priority ?? "—"}`), (() => {
					const time = cardTimeOf(item);
					return h("span", {
						className: "badge",
						"data-card-time": String(time),
						title: new Date(time).toLocaleString()
					}, `🕒 ${relativeBoardTime(time, label)}`);
				})(), run?.createdAt && (() => {
					const d = formatDurationCompact((run.updatedAt ?? Date.now()) - run.createdAt);
					return d ? h("span", {
						className: "badge",
						"data-card-duration": d
					}, `⏱ ${d}`) : null;
				})(), Number(run?.budget?.totalTokens ?? 0) > 0 && h("span", {
					className: "badge",
					"data-card-tokens": String(run.budget.totalTokens)
				}, `🪙 ${run.budget.totalTokens}`), item.reworkCount > 0 && h("span", { className: "badge badge-info" }, `${label("reworkRoundBadge", boardText.en.reworkRoundBadge)}${item.reworkCount}`), activeChat && h("span", { className: "badge badge-ok" }, label("chatActiveBadge", boardText.en.chatActiveBadge))), waitingChat && h("div", {
					className: "tsn-triage-card warn",
					style: {
						marginTop: "6px",
						padding: "7px 9px"
					}
				}, h("span", { className: "small" }, waitingChat.question || waitingChat.tool ? `${label("waitingChatBanner", boardText.en.waitingChatBanner)}: ${waitingChat.question || waitingChat.tool}` : label("waitingChatBanner", boardText.en.waitingChatBanner))), currentStages.length > 0 && h("p", { className: "task-card-stage small" }, currentStages.join(" · ").slice(0, 180)), runError && !activeChat && (item.activeRunId || !["backlog", "ready"].includes(item.status)) && h("p", { className: "task-card-error error small" }, runError), !locked && run?.status === "recovery_required" && !activeChat && h("div", {
					className: "tsn-triage-card warn small",
					"data-card-recovery-hint": item.id,
					style: {
						marginTop: "6px",
						padding: "6px 8px"
					}
				}, label("recoveryCardHint", boardText.en.recoveryCardHint)), !locked && meta.value?.start?.allowed === false && String(meta.value?.start?.reason ?? "").includes("CWD_WRITE_CONFLICT") && h("div", {
					className: "tsn-triage-card warn small",
					"data-card-cwd-conflict": item.id,
					style: {
						marginTop: "6px",
						padding: "6px 8px"
					}
				}, `⚠ ${label("cwdBusyHint", boardText.en.cwdBusyHint)}`), h("div", { className: "row task-card-actions" }, shouldInspect ? inspectButton(true) : !item.teamRevisionId && typeof onEdit === "function" ? h("button", {
					type: "button",
					disabled: locked || meta.value?.edit?.allowed !== true,
					className: "primary task-card-primary",
					onClick: () => !locked && meta.value?.edit?.allowed === true && onEdit(item)
				}, label("assignTeam", boardText.en.assignTeam)) : action("start", onStart, true), item.status === "review" && !item.activeRunId && typeof onAccept === "function" && h("button", {
					type: "button",
					className: "tsn-card-step-btn",
					"data-card-accept": item.id,
					disabled: locked || meta.value?.accept?.allowed !== true,
					title: meta.value?.accept?.allowed === true ? label("acceptCardTitle", boardText.en.acceptCardTitle) : reasonText(meta.reason || meta.value?.accept?.reason || "action_forbidden"),
					onClick: () => {
						if (!locked && meta.value?.accept?.allowed === true) onAccept(item);
					}
				}, label("acceptCardBtn", boardText.en.acceptCardBtn)), !item.activeRunId && meta.value?.nextColumn && typeof onMove === "function" && h("button", {
					type: "button",
					disabled: locked,
					className: "tsn-card-step-btn",
					"data-advance-column": meta.value.nextColumn.status,
					onClick: () => move(binding, meta.value.nextColumn.status)
				}, meta.value.nextColumn.title ? `${label("advanceToBtn", boardText.en.advanceToBtn)} ${meta.value.nextColumn.title}` : label("advanceToReviewBtn", boardText.en.advanceToReviewBtn)), !locked && !activeChat && !(run?.status === "recovery_required" && (String(run?.error ?? "").includes("UNCERTAIN_EFFECT") || Object.values(run?.nodes ?? {}).some((node) => String(node?.error ?? "").includes("UNCERTAIN_EFFECT")))) && meta.value?.continueStage?.allowed === true && typeof onContinue === "function" && h("button", {
					type: "button",
					className: "tsn-card-step-btn",
					...meta.value.continueStage.hasChatTurn ? { "data-continue-adopt": item.id } : { "data-continue-stage": item.id },
					onClick: () => onContinue(item, { adoptChatTurn: Boolean(meta.value.continueStage.hasChatTurn) })
				}, meta.value.continueStage.hasChatTurn ? `${label("continueAdoptBtn", boardText.en.continueAdoptBtn)} ${localizedStageTitle({
					id: meta.value.continueStage.nextNodeId,
					title: meta.value.continueStage.nextLabel
				}, isRuLocale) || label("statusPillReview", boardText.en.statusPillReview)}` : `${label("continueStageBtn", boardText.en.continueStageBtn)} ${localizedStageTitle({
					id: meta.value.continueStage.interruptedNodeId,
					title: meta.value.continueStage.interruptedLabel
				}, isRuLocale)}`), shouldInspect && !item.activeRunId && item.status === "blocked" && meta.value?.start?.allowed === true && action("start", onStart, false), !item.archivedAt && !["done", "blocked"].includes(item.status) && typeof onCancelItem === "function" && h("button", {
					type: "button",
					className: "tsn-card-chip-btn danger",
					disabled: locked,
					"data-cancel-item": item.id,
					title: label("cancelItemTitle", boardText.en.cancelItemTitle),
					onClick: fireConfirm(async () => {
						if (locked) return;
						if (await askConfirm(label("cancelItemConfirm", boardText.en.cancelItemConfirm), label("cancelItemBtn", boardText.en.cancelItemBtn))) return await onCancelItem(item);
					})
				}, label("cancelItemBtn", boardText.en.cancelItemBtn))), h("div", { className: "task-card-toolbar" }, openSessionButton(), !item.activeRunId && item.status !== "backlog" && allowed.includes("backlog") && typeof onMove === "function" && h("button", {
					type: "button",
					disabled: locked,
					className: "tsn-card-chip-btn",
					"data-return-backlog": item.id,
					title: label("returnBacklogTitle", boardText.en.returnBacklogTitle),
					onClick: () => move(binding, "backlog")
				}, label("returnBacklogBtn", boardText.en.returnBacklogBtn)), isColStatus && !item.activeRunId && shouldInspect && meta.value?.start?.allowed === true && typeof onStart === "function" && h("button", {
					type: "button",
					disabled: locked,
					className: "tsn-card-chip-btn",
					"data-rerun-stage": item.id,
					onClick: () => onStart(item)
				}, label("rerunStageBtn", boardText.en.rerunStageBtn)), cloneButton(), canUpgradeTeam && h("button", {
					type: "button",
					disabled: locked,
					className: "tsn-card-chip-btn",
					"data-upgrade-team": latestTeamForDraft.id,
					onClick: () => !locked && onUpgradeTeam(item, latestTeamForDraft)
				}, `${label("upgradeTeamBtn", boardText.en.upgradeTeamBtn)}${latestTeamForDraft.revision}`), h("div", { className: "task-card-move" }, h("select", {
					className: "tsn-card-move-select",
					value: "",
					"data-task-move": item.id,
					disabled: !canMove,
					"aria-label": `${label("move", "Move")}: ${item.title}`,
					onChange: (event) => {
						const target = event.target.value;
						if (target) return move(binding, target);
					}
				}, h("option", { value: "" }, label("moveQuickPlaceholder", boardText.en.moveQuickPlaceholder)), ...allColumns.filter((column) => {
					const apiCol = apiStatusForColumn(column);
					if (column === displayColumnFor(item) || apiCol === item.status) return false;
					const colEntry = colMap.get(column);
					const itemTeamKey = team?.draftId || team?.id || "";
					if (colEntry?.scopedTeamKey && itemTeamKey && colEntry.scopedTeamKey !== itemTeamKey) return false;
					if (!column.startsWith("col:")) return true;
					return allowed.includes(column) || allowed.includes(apiCol) || (team?.team?.kanbanColumns ?? []).some((c) => `col:${c.id}` === apiCol);
				}).map((column) => {
					const isColTarget = column.startsWith("col:");
					const colEntry = isColTarget ? (team?.team?.kanbanColumns ?? []).find((c) => `col:${c.id}` === apiStatusForColumn(column)) ?? colMap.get(column) : null;
					const isAllowed = allowed.includes(column) || allowed.includes(apiStatusForColumn(column));
					const autoTag = isColTarget && colEntry && colEntry.autoStart !== false ? ` (${label("colAutoStart", boardText.en.colAutoStart)})` : "";
					return h("option", {
						key: column,
						value: column,
						disabled: !isAllowed
					}, `${columnTitle(column, team?.team ?? run?.snapshot?.team)}${autoTag}${isAllowed ? "" : ` — ${label("moveNotAllowed", "not allowed")}`}`);
				})))), pendingIds.includes(item.id) && h("p", {
					className: "small",
					role: "status"
				}, label("movingCard", "Saving move…")), h("details", { className: "task-card-secondary" }, h("summary", null, label("boardMore", boardText.en.boardMore)), redundantRunStatus && h("span", { className: "badge" }, `${label("run", "Run")}: ${status(run.status)}`), h("p", { className: "task-card-description small muted" }, String(item.description ?? "")), h("div", { className: "row" }, action("edit", onEdit), shouldInspect && meta.value?.start?.allowed === true && action("start", onStart), !shouldInspect && runId && inspectButton(), item.status !== "review" && meta.value?.accept?.allowed && action("accept", onAccept), typeof onArchiveItem === "function" && h("button", {
					type: "button",
					disabled: locked || Boolean(item.activeRunId),
					"data-archive-item": item.id,
					title: item.activeRunId ? reasonText("ITEM_HAS_ACTIVE_RUN") : label("boardArchiveCardTitle", boardText.en.boardArchiveCardTitle),
					onClick: () => {
						if (!locked && !item.activeRunId) onArchiveItem(item);
					}
				}, label("boardArchiveCardBtn", boardText.en.boardArchiveCardBtn)), typeof onDeleteItem === "function" && h("button", {
					type: "button",
					className: "danger",
					disabled: locked || Boolean(item.activeRunId),
					"data-delete-item": item.id,
					title: item.activeRunId ? reasonText("ITEM_HAS_ACTIVE_RUN") : label("boardDeleteCardTitle", boardText.en.boardDeleteCardTitle),
					onClick: fireConfirm(async () => {
						if (locked || item.activeRunId) return;
						if (await askConfirm(label("boardDeleteCardConfirm", boardText.en.boardDeleteCardConfirm), label("boardDeleteCardBtn", boardText.en.boardDeleteCardBtn))) return onDeleteItem(item);
					})
				}, label("boardDeleteCardBtn", boardText.en.boardDeleteCardBtn))), !canMove && !locked && h("p", { className: "small muted task-card-move-reason" }, moveReason), rawError && h("details", { className: "task-card-technical" }, h("summary", null, label("technicalDetails", boardText.en.technicalDetails)), h("pre", null, rawError))));
			}
			const hasActiveFilters = Boolean(search || teamFilter || filter !== "all" || sort !== "time" || effectiveShowArchive || serviceCount > 0 && !showService);
			const resetAllFilters = () => {
				stopDrag();
				stopColumnDrag();
				setFilter("all");
				setQuery("");
				setTeamFilter("");
				setSort("time");
				setShowService(false);
				setShowArchive(false);
				onArchiveChange?.(false);
			};
			const sortCardPair = (a, b) => {
				if (sort === "priority") {
					const dp = Number(b.priority ?? 5) - Number(a.priority ?? 5);
					if (dp !== 0) return dp;
					return cardTimeOf(b) - cardTimeOf(a);
				}
				if (sort === "activity") {
					const ta = Math.max(Number(a.updatedAt ?? 0), Number(runFor(a)?.updatedAt ?? 0));
					const tb = Math.max(Number(b.updatedAt ?? 0), Number(runFor(b)?.updatedAt ?? 0));
					if (tb !== ta) return tb - ta;
					return cardTimeOf(b) - cardTimeOf(a);
				}
				return cardTimeOf(b) - cardTimeOf(a);
			};
			return h("div", { className: "task-board-wrap" }, h("div", { className: "task-board-toolbar" }, h("div", {
				className: "task-board-filters",
				role: "group",
				"aria-label": label("board", "Task board")
			}, ...FILTERS.map((key) => h("button", {
				key,
				type: "button",
				className: "task-board-filter",
				"data-board-filter": key,
				"aria-pressed": filter === key,
				onClick: () => {
					stopDrag();
					setFilter(key);
				}
			}, `${label(`board_${key}`, boardText.en[`board_${key}`])} · ${key === "all" ? scope.length : scope.filter((item) => groups.get(item.id) === key).length}`))), h("div", { className: "task-board-controls" }, h("input", {
				type: "search",
				className: "task-board-search",
				"data-board-search": "true",
				value: query,
				placeholder: label("boardSearch", boardText.en.boardSearch),
				"aria-label": label("boardSearch", boardText.en.boardSearch),
				onChange: (event) => {
					stopDrag();
					setQuery(event.target.value);
				}
			}), h("select", {
				className: "task-board-team-filter",
				value: teamFilter,
				"aria-label": label("boardTeamFilter", boardText.en.boardTeamFilter),
				onChange: (event) => {
					stopDrag();
					setTeamFilter(event.target.value);
				}
			}, h("option", { value: "" }, label("boardAllTeams", boardText.en.boardAllTeams)), teams.some(([id]) => id === "__unassigned__") && h("option", {
				key: "__unassigned__",
				value: "__unassigned__"
			}, label("awaitingTeam", boardText.en.awaitingTeam)), ...teamGroups.map((grp) => grp.options.length > 1 ? h("optgroup", {
				key: grp.key,
				label: grp.label
			}, ...grp.options.map((opt) => h("option", {
				key: opt.id,
				value: opt.id
			}, opt.label))) : h("option", {
				key: grp.options[0].id,
				value: grp.options[0].id
			}, grp.options[0].label))), h("select", {
				className: "task-board-sort",
				"data-board-sort": "true",
				value: sort,
				"aria-label": label("boardSortLabel", boardText.en.boardSortLabel),
				onChange: (event) => {
					stopDrag();
					setSort(event.target.value);
				}
			}, h("option", { value: "time" }, label("boardSortTime", boardText.en.boardSortTime)), h("option", { value: "priority" }, label("boardSortPriority", boardText.en.boardSortPriority)), h("option", { value: "activity" }, label("boardSortActivity", boardText.en.boardSortActivity))), h("button", {
				type: "button",
				className: "task-board-compact-toggle",
				"data-board-compact": "true",
				"aria-pressed": compact,
				onClick: () => setCompact(!compact)
			}, label("boardCompactBtn", boardText.en.boardCompactBtn)), serviceCount > 0 && h("button", {
				type: "button",
				className: "task-board-service-toggle",
				"aria-pressed": showService,
				title: label("boardServiceRule", boardText.en.boardServiceRule),
				onClick: () => {
					stopDrag();
					setShowService(!showService);
				}
			}, `${label(showService ? "boardHideService" : "boardShowService", showService ? boardText.en.boardHideService : boardText.en.boardShowService)} · ${serviceCount}`), h("label", { className: "check task-board-empty-toggle" }, h("input", {
				type: "checkbox",
				checked: effectiveHideEmpty,
				onChange: (event) => {
					setHideEmpty(event.target.checked);
					if (canEditLayout) persistLayout({
						...currentLayoutData(),
						hideEmpty: event.target.checked
					});
				}
			}), label("boardHideEmpty", boardText.en.boardHideEmpty)), hiddenCardCount > 0 && h("button", {
				type: "button",
				className: "task-board-hidden-toggle",
				"data-hidden-cards": String(hiddenCardCount),
				title: label("boardColumnsHiddenHint", boardText.en.boardColumnsHiddenHint),
				onClick: () => persistLayout({
					...currentLayoutData(),
					hiddenColumns: []
				})
			}, `${label("boardColumnHiddenCount", boardText.en.boardColumnHiddenCount)}: ${hiddenCardCount} — ${label("boardColumnShowHidden", boardText.en.boardColumnShowHidden)}`), h("button", {
				type: "button",
				className: "task-board-columns-btn",
				"aria-pressed": showLayoutPanel,
				"data-board-columns-toggle": "true",
				onClick: () => {
					stopDrag();
					stopColumnDrag();
					setShowLayoutPanel(!showLayoutPanel);
				}
			}, label("boardColumnsBtn", boardText.en.boardColumnsBtn)), doneCount > 0 && !effectiveShowArchive && typeof onBulkArchiveDone === "function" && h("button", {
				type: "button",
				className: "task-board-bulk-archive",
				"data-bulk-archive-done": "true",
				"data-archive-done": "true",
				disabled: busy,
				onClick: () => void onBulkArchiveDone().catch((error) => setNotice(errorText(error)))
			}, `${label("boardBulkArchiveDone", boardText.en.boardBulkArchiveDone)} · ${doneCount}`), (archivedCount > 0 || effectiveShowArchive) && h("button", {
				type: "button",
				className: "task-board-archive-toggle",
				"aria-pressed": effectiveShowArchive,
				"data-archive-toggle": "true",
				onClick: () => {
					stopDrag();
					stopColumnDrag();
					const nextArch = !effectiveShowArchive;
					setShowArchive(nextArch);
					onArchiveChange?.(nextArch);
				}
			}, `${label("boardArchiveBtn", boardText.en.boardArchiveBtn)} · ${archivedCount}`), effectiveShowArchive && archivedCount > 0 && typeof onClearArchive === "function" && h("button", {
				type: "button",
				className: "danger task-board-clear-archive",
				"data-clear-archive": "true",
				disabled: busy,
				onClick: fireConfirm(async () => {
					if (await askConfirm(label("boardClearArchiveConfirm", boardText.en.boardClearArchiveConfirm), label("boardClearArchiveBtn", boardText.en.boardClearArchiveBtn))) try {
						await onClearArchive();
					} catch (error) {
						setNotice(errorText(error));
					}
				})
			}, label("boardClearArchiveBtn", boardText.en.boardClearArchiveBtn)), hasActiveFilters && h("button", {
				type: "button",
				className: "task-board-reset-filters",
				"data-board-reset-filters": "true",
				onClick: resetAllFilters
			}, label("boardResetFilters", boardText.en.boardResetFilters)), h("span", { className: "task-board-count" }, `${label("boardShown", boardText.en.boardShown)}: ${visible.length} / ${items.length}`)), serviceCount > 0 && !showService && h("p", { className: "small muted task-board-service-note" }, `${serviceCount} ${label("boardServiceHidden", boardText.en.boardServiceHidden)}. ${label("boardServiceRule", boardText.en.boardServiceRule)}`)), typeof onQuickAdd === "function" && !effectiveShowArchive && h("form", {
				className: "tsn-quick-add-form",
				"data-quick-add-form": "true",
				onSubmit: async (event) => {
					event.preventDefault();
					const title = quickTitle.trim();
					if (!title || busy || quickBusy) return;
					setQuickBusy(true);
					setNotice("");
					try {
						await onQuickAdd({ title });
						setQuickTitle("");
					} catch (error) {
						setNotice(errorText(error));
					} finally {
						setQuickBusy(false);
					}
				}
			}, h("input", {
				type: "text",
				className: "tsn-quick-add-input",
				"data-quick-add-input": "true",
				value: quickTitle,
				disabled: busy || quickBusy,
				placeholder: label("quickAddPlaceholder", boardText.en.quickAddPlaceholder),
				"aria-label": label("quickAddPlaceholder", boardText.en.quickAddPlaceholder),
				onChange: (event) => setQuickTitle(event.target.value)
			}), h("button", {
				type: "submit",
				className: "tsn-quick-add-submit",
				"data-quick-add-submit": "true",
				disabled: busy || quickBusy || !quickTitle.trim()
			}, label("quickAddSubmit", boardText.en.quickAddSubmit))), undoArchiveInfo?.ids?.length > 0 && typeof onUndoArchive === "function" && h("div", {
				className: "tsn-undo-toast",
				"data-undo-toast": "true",
				role: "status",
				"aria-live": "polite"
			}, h("span", null, `${label("undoArchiveBanner", boardText.en.undoArchiveBanner)} ${undoArchiveInfo.label || undoArchiveInfo.ids.length}`), h("button", {
				type: "button",
				className: "tsn-pill-btn",
				"data-undo-archive": "true",
				disabled: busy,
				onClick: () => void onUndoArchive()
			}, label("undoBtn", boardText.en.undoBtn))), visible.length === 0 && h("p", { className: "task-board-empty" }, items.length === 0 || !hasActiveFilters ? label("boardNoTasksYet", boardText.en.boardNoTasksYet) : label("boardNoMatches", boardText.en.boardNoMatches)), h("p", {
				className: "task-board-notice",
				role: "status",
				"aria-live": "polite",
				"aria-atomic": true
			}, notice), showLayoutPanel && h("section", {
				className: "card stack task-board-columns-panel",
				"data-board-columns-panel": "true",
				"aria-label": label("boardColumnsTitle", boardText.en.boardColumnsTitle)
			}, h("div", { className: "row between" }, h("strong", null, label("boardColumnsTitle", boardText.en.boardColumnsTitle)), h("div", { className: "row" }, h("button", {
				type: "button",
				disabled: !canEditLayout,
				className: "tsn-pill-btn",
				"data-layout-preset": "all",
				onClick: () => persistLayout({
					...currentLayoutData(),
					hiddenColumns: []
				})
			}, label("boardColumnsPresetAll", boardText.en.boardColumnsPresetAll)), h("button", {
				type: "button",
				disabled: !canEditLayout,
				className: "tsn-pill-btn",
				"data-layout-preset": "kanban",
				onClick: () => persistLayout({
					...currentLayoutData(),
					hiddenColumns: ["ready", "running"]
				})
			}, label("boardColumnsPresetKanban", boardText.en.boardColumnsPresetKanban)), h("button", {
				type: "button",
				disabled: !canEditLayout,
				className: "tsn-pill-btn",
				"data-layout-preset": "compact",
				onClick: () => persistLayout({
					...currentLayoutData(),
					hiddenColumns: [
						"ready",
						...colMap.keys(),
						"blocked"
					]
				})
			}, label("boardColumnsPresetCompact", boardText.en.boardColumnsPresetCompact)), h("button", {
				type: "button",
				disabled: !canEditLayout,
				className: "tsn-pill-btn danger",
				"data-layout-reset": "true",
				onClick: () => persistLayout(null)
			}, label("boardColumnsReset", boardText.en.boardColumnsReset)))), h("p", {
				className: "small muted",
				style: { margin: 0 }
			}, `${label("boardColumnsScope", boardText.en.boardColumnsScope)}: ${layoutScope === "default" ? label("boardColumnsScopeDefault", boardText.en.boardColumnsScopeDefault) : label("boardColumnsScopeTeam", boardText.en.boardColumnsScopeTeam)} · ${label("boardColumnsDragHint", boardText.en.boardColumnsDragHint)}`), (() => {
				const canEditSettings = typeof onSaveSettings === "function" && !busy;
				const commitArchiveDays = () => {
					if (skipBlurCommit.current.delete("archiveDays")) return;
					if (!canEditSettings || archiveDaysDraft === "") return;
					const days = Math.max(0, Math.min(365, Math.trunc(Number(archiveDaysDraft) || 0)));
					setArchiveDaysDraft("");
					onSaveSettings(days > 0 ? { archiveAfterDays: days } : {}).catch((error) => setNotice(errorText(error)));
				};
				return h("div", {
					className: "row",
					"data-archive-settings": "true",
					style: {
						gap: "8px",
						alignItems: "center",
						flexWrap: "wrap"
					}
				}, h("span", {
					className: "small",
					style: { fontWeight: 600 }
				}, label("boardArchiveDaysLabel", boardText.en.boardArchiveDaysLabel)), h("input", {
					type: "number",
					min: 0,
					max: 365,
					className: "tsn-archive-days-input",
					"data-archive-days": "true",
					disabled: !canEditSettings,
					value: String(archiveDaysDraft === "" ? boardSettings?.archiveAfterDays ?? 0 : archiveDaysDraft),
					onChange: (event) => setArchiveDaysDraft(event.target.value === "" ? "" : Math.max(0, Math.min(365, Number(event.target.value) || 0))),
					onBlur: commitArchiveDays,
					onKeyDown: (event) => {
						if (event.key === "Enter") {
							commitArchiveDays();
							skipBlurCommit.current.add("archiveDays");
							event.currentTarget.blur?.();
						} else if (event.key === "Escape") {
							event.preventDefault();
							skipBlurCommit.current.add("archiveDays");
							setArchiveDaysDraft("");
							event.currentTarget.blur?.();
						}
					}
				}), h("span", { className: "small muted" }, label("boardArchiveDaysSuffix", boardText.en.boardArchiveDaysSuffix)), h("span", { className: "small muted" }, label("boardArchiveDaysHint", boardText.en.boardArchiveDaysHint)));
			})(), h("div", {
				className: "stack",
				style: { gap: "6px" }
			}, ...allColumns.map((column, idx) => {
				const meta = colMap.get(column);
				const count = visible.filter((item) => displayColumnFor(item) === column).length;
				const isHidden = hiddenSet.has(column);
				const commitTitle = () => {
					if (skipBlurCommit.current.delete(`col:${column}`)) return;
					if (!Object.prototype.hasOwnProperty.call(customTitleDraft, column)) return;
					const draft = String(customTitleDraft[column] ?? "");
					const titles = { ...layoutCustomTitles };
					if (draft.trim()) titles[column] = draft.trim().slice(0, 60);
					else delete titles[column];
					setCustomTitleDraft((current) => {
						const next = { ...current };
						delete next[column];
						return next;
					});
					persistLayout({
						...currentLayoutData(),
						customTitles: titles
					});
				};
				return h("div", {
					key: column,
					"data-layout-col-row": column,
					className: "task-board-col-row",
					style: { opacity: isHidden ? .55 : 1 }
				}, h("div", {
					className: "row",
					style: {
						minWidth: 0,
						flex: "1 1 auto",
						flexWrap: "wrap"
					}
				}, h("label", {
					className: "check",
					style: {
						margin: 0,
						gap: "6px"
					}
				}, h("input", {
					type: "checkbox",
					"data-layout-col-visible": column,
					checked: !isHidden,
					disabled: !canEditLayout,
					onChange: (event) => {
						const checked = event.target.checked;
						persistLayout({
							...currentLayoutData(),
							hiddenColumns: checked ? [...hiddenSet].filter((key) => key !== column) : [...hiddenSet, column]
						});
					}
				}), h("span", { style: { fontWeight: 600 } }, `${idx + 1}. ${columnTitle(column)}`)), meta && h("span", { className: "badge badge-info" }, `👤 ${meta.roleTitle || meta.role}`), !meta && h("span", { className: "badge" }, label("boardColumnSystem", boardText.en.boardColumnSystem)), h("span", { className: "badge" }, String(count))), h("div", { className: "row" }, h("input", {
					type: "text",
					className: "tsn-col-title-input",
					"data-layout-col-title": column,
					value: String(customTitleDraft[column] ?? layoutCustomTitles[column] ?? ""),
					placeholder: label("boardColumnsCustomTitle", boardText.en.boardColumnsCustomTitle),
					disabled: !canEditLayout,
					maxLength: 60,
					onChange: (event) => setCustomTitleDraft((current) => ({
						...current,
						[column]: event.target.value
					})),
					onBlur: commitTitle,
					onKeyDown: (event) => {
						if (event.key === "Enter") {
							commitTitle();
							skipBlurCommit.current.add(`col:${column}`);
							event.currentTarget.blur?.();
						} else if (event.key === "Escape") {
							event.preventDefault();
							skipBlurCommit.current.add(`col:${column}`);
							setCustomTitleDraft((current) => {
								const next = { ...current };
								delete next[column];
								return next;
							});
							event.currentTarget.blur?.();
						}
					}
				}), h("button", {
					type: "button",
					disabled: !canEditLayout || idx === 0,
					className: "tsn-pill-btn",
					"aria-label": label("boardColumnUp", boardText.en.boardColumnUp),
					"data-layout-col-up": column,
					onClick: () => {
						if (idx === 0) return;
						const order = [...allColumns];
						[order[idx - 1], order[idx]] = [order[idx], order[idx - 1]];
						persistLayout({
							...currentLayoutData(),
							columnOrder: order
						});
					}
				}, "↑"), h("button", {
					type: "button",
					disabled: !canEditLayout || idx === allColumns.length - 1,
					className: "tsn-pill-btn",
					"aria-label": label("boardColumnDown", boardText.en.boardColumnDown),
					"data-layout-col-down": column,
					onClick: () => {
						if (idx === allColumns.length - 1) return;
						const order = [...allColumns];
						[order[idx], order[idx + 1]] = [order[idx + 1], order[idx]];
						persistLayout({
							...currentLayoutData(),
							columnOrder: order
						});
					}
				}, "↓")));
			}))), h("div", {
				className: `task-board board${compact ? " task-board--compact" : ""}`,
				"aria-label": label("board", "Task board")
			}, ...columns.map((column) => {
				const allowed = allowedColumns.includes(column);
				const contents = visible.filter((item) => displayColumnFor(item) === column).sort(sortCardPair);
				const colMeta = colMap.get(column);
				const sessionLabel = colMeta ? label(colMeta.sessionMode === "fresh" ? "colSessionFresh" : colMeta.sessionMode === "reuse_card" ? "colSessionReuseCard" : "colSessionReuseRole", boardText.en[colMeta.sessionMode === "fresh" ? "colSessionFresh" : colMeta.sessionMode === "reuse_card" ? "colSessionReuseCard" : "colSessionReuseRole"]) : "";
				return h("section", {
					key: column,
					"data-column": column,
					className: `task-column column${dragged ? allowed ? " task-column--allowed" : " task-column--forbidden" : ""}${draggedColumn && draggedColumn !== column ? " task-column--reorder-target" : ""}`,
					onDragOver: (event) => {
						if (columnDrag.current) {
							if (event.dataTransfer?.files?.length || !Array.from(event.dataTransfer?.types ?? []).includes(COLUMN_MIME)) return;
							event.preventDefault();
							event.dataTransfer.dropEffect = "move";
							return;
						}
						if (!drag.current || event.dataTransfer?.files?.length || !Array.from(event.dataTransfer?.types ?? []).includes(MIME)) return;
						event.preventDefault();
						event.dataTransfer.dropEffect = allowed ? "move" : "none";
					},
					onDrop: (event) => {
						const draggedCol = columnInternalPayload(event);
						if (draggedCol) {
							event.preventDefault();
							stopColumnDrag();
							reorderColumn(draggedCol, column);
							return;
						}
						event.preventDefault();
						const binding = internalPayload(event);
						stopDrag();
						if (binding) return move(binding, column);
					}
				}, h("h3", {
					draggable: canEditLayout,
					className: `task-column-title${canEditLayout ? " task-column-title--draggable" : ""}`,
					"data-column-title": column,
					title: canEditLayout ? label("boardColumnsDragHint", boardText.en.boardColumnsDragHint) : void 0,
					onDragStart: (event) => beginColumnDrag(event, column),
					onDragEnd: stopColumnDrag
				}, `${columnTitle(column)} · ${contents.length}`), colMeta && h("div", {
					className: "row",
					style: {
						gap: "4px",
						marginBottom: "6px"
					},
					"data-column-role-meta": colMeta.id
				}, colMeta.role && h("span", { className: "badge badge-info" }, `👤 ${colMeta.roleTitle || colMeta.role}`), sessionLabel && h("span", { className: "badge" }, sessionLabel), colMeta.autoStart !== false && h("span", {
					className: "badge badge-ok",
					"data-col-autostart": colMeta.id
				}, label("colAutoStart", boardText.en.colAutoStart)), colMeta.readOnly && h("span", { className: "badge" }, label("colReadOnly", boardText.en.colReadOnly)), colMeta.autoAdvance && h("span", { className: "badge badge-ok" }, label("colAutoAdvance", boardText.en.colAutoAdvance))), dragged && h("p", { className: "task-column-drop-hint small" }, allowed ? label("dropCardHere", "Drop here to move") : label("moveNotAllowed", "Move not allowed")), ...contents.map(card));
			})));
		};
	}
	//#endregion
	//#region triage-advisor.js
	/**
	* Isomorphic Layer-0 AI Task Triage, Coordinator Mode Presets, and Role Templates
	* for `@local/dsh-team-studio`. Zero Node-only imports so both Host and browser UI can share it.
	*/
	const COORDINATOR_MODES = [
		"orchestrator",
		"gatekeeper",
		"none"
	];
	const ROLE_TOOL_LIST = [
		"read",
		"glob",
		"grep",
		"write",
		"edit",
		"pwsh"
	];
	Object.freeze({
		analysis: 0,
		"project-edit": 1,
		"trusted-exec": 2
	});
	function allowedToolForPolicy(mode, tool) {
		if (mode === "trusted-exec") return ROLE_TOOL_LIST.includes(tool);
		if (mode === "project-edit") return [
			"read",
			"glob",
			"grep",
			"write",
			"edit"
		].includes(tool);
		return [
			"read",
			"glob",
			"grep"
		].includes(tool);
	}
	const COORDINATOR_MODE_PRESETS = {
		orchestrator: {
			id: "orchestrator",
			titleRu: "Активный оркестратор",
			titleEn: "Active orchestrator",
			badgeRu: "План + контроль + синтез",
			badgeEn: "Plan + gates + synthesis",
			descRu: "Сначала декомпозирует задачу, раздаёт адресные директивы ролям, при необходимости пропускает лишние этапы, проверяет гейты и собирает финальный отчёт.",
			descEn: "Decomposes the task upfront, dispatches tailored role directives, validates stage gates and synthesizes the final result."
		},
		gatekeeper: {
			id: "gatekeeper",
			titleRu: "Приёмщик гейтов",
			titleEn: "Gate reviewer",
			badgeRu: "Проверка гейтов",
			badgeEn: "Gate verification",
			descRu: "Не тратит токены на старте, а включается на этапах с контролем лида и при авто-приёмке для вердикта accept / rework.",
			descEn: "Runs only on lead-gated stages and auto-acceptance to issue an accept/rework verdict."
		},
		none: {
			id: "none",
			titleRu: "Без координатора",
			titleEn: "No coordinator",
			badgeRu: "Прямой конвейер",
			badgeEn: "Direct pipeline",
			descRu: "Роли работают напрямую по этапам конвейера без участия лида; результат уходит сразу на приёмку человеку или в Done.",
			descEn: "Stage roles execute directly without a coordinator step; final output goes straight to human review or Done."
		}
	};
	const COORDINATOR_PERSONA_PRESETS = [
		{
			id: "architect-lead",
			labelRu: "Архитектор-оркестратор",
			labelEn: "Architect orchestrator",
			titleRu: "Тимлид-архитектор",
			tools: [
				"read",
				"glob",
				"grep"
			],
			promptRu: "Ты тимлид-оркестратор. На этапе планирования изучи задачу и проект, выдели ключевые файлы, риски и сформулируй чёткие задания для каждой роли. На этапе приёмки и синтеза проверь доказательства, сопоставь изменения с критериями и выдай объективный вердикт.",
			promptEn: "You are an orchestrator lead. During planning, inspect the task and project, identify key files and risks, and assign clear directives to each role. During acceptance and synthesis, verify evidence against the acceptance criteria and issue an objective verdict."
		},
		{
			id: "strict-gate",
			labelRu: "Строгий QA-приёмщик",
			labelEn: "Strict QA gatekeeper",
			titleRu: "Лид приёмки",
			tools: [
				"read",
				"glob",
				"grep",
				"pwsh"
			],
			promptRu: "Ты строгий лид приёмки. Проверяй факты, реальные файлы и результаты тестов перед принятием. Если не хватает проверок или есть регрессии — отправляй на доработку (rework) с точным списком замечаний.",
			promptEn: "You are a strict QA gatekeeper. Verify real files, facts, and test outputs before accepting. If checks are missing or regressions appear, send back for rework with an exact list of findings."
		},
		{
			id: "council-synth",
			labelRu: "Синтезатор мнений",
			labelEn: "Council synthesizer",
			titleRu: "Модератор совета",
			tools: [
				"read",
				"glob",
				"grep"
			],
			promptRu: "Ты модератор и синтезатор команды. Сравни аргументы аналитиков и ревьюеров, выяви противоречия, сформулируй единый план решения и оцени его полноту.",
			promptEn: "You are the team moderator and synthesizer. Compare findings from analysts and reviewers, resolve contradictions, formulate a unified solution plan, and evaluate its completeness."
		}
	];
	const ROLE_PRESETS = [
		{
			id: "analyst",
			name: "analyst",
			titleRu: "Аналитик",
			titleEn: "Analyst",
			tools: [
				"read",
				"glob",
				"grep"
			],
			promptRu: "Изучи задачу и кодовую базу в режиме чтения. Найди релевантные файлы, ограничения и сформулируй пошаговый план реализации.",
			promptEn: "Explore the task and codebase in read-only mode. Identify relevant files and constraints, and produce a step-by-step implementation plan."
		},
		{
			id: "developer",
			name: "developer",
			titleRu: "Разработчик",
			titleEn: "Developer",
			tools: [
				"read",
				"glob",
				"grep",
				"write",
				"edit",
				"pwsh"
			],
			promptRu: "Реализуй задачу аккуратно и минимально необходимыми изменениями. Запусти релевантные тесты/проверки и опиши итог с точными фактами.",
			promptEn: "Implement the task with clean, minimal changes. Run relevant tests/checks and report the outcome with exact evidence."
		},
		{
			id: "reviewer",
			name: "reviewer",
			titleRu: "Ревьюер",
			titleEn: "Reviewer",
			tools: [
				"read",
				"glob",
				"grep"
			],
			promptRu: "Проведи независимое ревью результата на корректность, граничные случаи, безопасность и соответствие критериям приёмки. Не вноси правки сам.",
			promptEn: "Perform an independent review for correctness, edge cases, security, and acceptance criteria compliance. Do not edit files yourself."
		},
		{
			id: "qa",
			name: "qa",
			titleRu: "QA-инженер",
			titleEn: "QA engineer",
			tools: [
				"read",
				"glob",
				"grep",
				"pwsh"
			],
			promptRu: "Проверь работоспособность решения, запусти тесты и сценарии воспроизведения, зафиксируй точный вывод команд без домыслов.",
			promptEn: "Verify the solution works, run tests and reproduction scenarios, and record exact command outputs without guesswork."
		},
		{
			id: "architect",
			name: "architect",
			titleRu: "Архитектор",
			titleEn: "Architect",
			tools: [
				"read",
				"glob",
				"grep"
			],
			promptRu: "Оцени архитектурные варианты, интерфейсы модулей и долгосрочные риски; предложи чистую структуру решения.",
			promptEn: "Evaluate architectural options, module interfaces, and long-term risks; propose a clean solution structure."
		}
	];
	function buildTriageSignature({ title = "", task = "", criteria = "", cwd = "" } = {}) {
		return JSON.stringify([
			String(title ?? "").trim(),
			String(task ?? "").trim(),
			String(criteria ?? "").trim(),
			String(cwd ?? "").trim()
		]);
	}
	function normalizeTeamEntry(item) {
		if (!item || typeof item !== "object") return null;
		const team = item.team && typeof item.team === "object" ? item.team : null;
		const name = String(team?.name ?? item.name ?? item.id ?? "").trim();
		const id = String(item.id ?? "").trim();
		if (!id || !name) return null;
		return {
			id,
			draftId: String(item.draftId ?? "").trim(),
			revision: Number(item.revision ?? 1),
			name,
			policyMode: String(team?.policy?.mode ?? item.policyMode ?? "analysis"),
			coordinatorMode: COORDINATOR_MODES.includes(team?.coordinatorMode ?? item.coordinatorMode) ? team?.coordinatorMode ?? item.coordinatorMode : "gatekeeper",
			coordinatorPrompt: String(team?.coordinator?.prompt ?? ""),
			coordinatorTools: Array.isArray(team?.coordinator?.tools ?? item.coordinatorTools) ? [...team?.coordinator?.tools ?? item.coordinatorTools] : [],
			roles: (Array.isArray(team?.roles ?? item.roles) ? team?.roles ?? item.roles : []).map((r) => {
				const tools = Array.isArray(r?.tools) ? [...r.tools] : r?.hasWrite ? [
					"read",
					"glob",
					"grep",
					"write",
					"edit"
				] : [
					"read",
					"glob",
					"grep"
				];
				return {
					name: String(r?.name ?? "").trim(),
					title: String(r?.title ?? "").trim(),
					tools,
					prompt: String(r?.prompt ?? "")
				};
			})
		};
	}
	function isDiagnosticFixture(teamEntry, taskText) {
		const hay = `${teamEntry.name}\n${teamEntry.draftId}\n${teamEntry.coordinatorPrompt}\n${teamEntry.roles.map((r) => r.prompt).join("\n")}`.toLowerCase();
		if (!(teamEntry.draftId === "builtin-self-test" || /\[(?:e\d+\s*)?smoke\]|\[self-test\]|facts\.txt|6\s*\*\s*7|только чтение тестового файла|диагностический запуск/.test(hay))) return false;
		return !/(smoke|self-test|facts\.txt|6\*7|диагностич)/i.test(taskText);
	}
	function isSmokeFixture(item) {
		const norm = normalizeTeamEntry(item);
		return norm ? isDiagnosticFixture(norm, "") : false;
	}
	//#endregion
	//#region client-team-editor.js
	const teamEditorText = {
		en: {
			composition: "Composition",
			instructions: "Instructions",
			rights: "Rights",
			limits: "Limits",
			participants: "Participants",
			selectedParticipant: "Selected participant",
			noTools: "No project tools",
			unsavedNewDraft: "New unsaved draft",
			savedUnpublished: "Draft saved · not published",
			matchesPublished: "Matches latest publication",
			changesSincePublished: "Changes since latest publication",
			noChanges: "No changes",
			firstPublication: "Not published yet",
			compositionChanged: "Composition / models",
			instructionsChanged: "Instructions",
			rightsChanged: "Rights",
			limitsChanged: "Limits",
			nameChanged: "Name",
			otherChanged: "Other settings",
			publicationHelp: "Save & publish in 1 click so this team becomes available to tasks and AI triage.",
			publishSavedOnlyHelp: "Publishes the last saved draft without saving newer edits — use Save & publish instead.",
			permissionsHelp: "Team policy limits each participant’s tools. Broadening policy does not auto-enable tools; narrowing removes forbidden tools.",
			inheritedTools: "Tools copied from the selected participant; review Rights before publishing.",
			legacyTokensHelp: "Tokens per model response (maxTokens), not the total run budget.",
			quotaHelp: "Shared input+output token budget enforced live by the server across turns and pipeline stages; exceeding it settles as budget_exceeded. Leave empty for no total cap.",
			teamWipHelp: "Concurrent active runs allowed per team (FIFO queue when full). Enforced uniformly on Studio board, chat dock, and external Task Board.",
			latestPublication: "Latest publication",
			technicalDetails: "Technical details",
			saveDraft: "Save draft",
			saveAndPublish: "Save & publish",
			gateScope: "Gate verification",
			orchestratorScope: "Active orchestrator",
			execScope: "Write & shell",
			editScope: "Project edit",
			readScope: "Read & analysis",
			policyAndQuota: "Policy ceiling & run budget",
			unsetQuota: "not set",
			coordModeLabel: "Coordinator mode",
			coordDisabledBanner: "Coordinator disabled (none) — pipeline stages execute directly without lead planning, gates, or synthesis.",
			coordPersonaLabel: "Coordinator presets:",
			roleTitle: "Display title (optional)",
			memberTools: "Participant tools",
			memberToolsHint: "Click pills to toggle tools. Locked tools (🔒) require Project edit or Trusted processes policy below.",
			rolePresetsLabel: "Add role preset:",
			advancedLimits: "Advanced limits (messages, parallel workers, attempts)",
			coordinatorCard: "Coordinator",
			teamWipLimit: "Team WIP limit (concurrent tasks)",
			teamWipUnlimited: "Unlimited",
			linkedTaskPendingTitle: "Team drafted for task",
			linkedTaskPendingHint: "Review roles, tools and limits below, then click Save & publish — the published team will automatically bind to this waiting task without starting it.",
			linkedTaskBoundTitle: "Published & attached to task",
			linkedTaskStartBtn: "▶ Start task now",
			linkedTaskBackChatBtn: "← Return to chat",
			linkedTaskOpenBoardBtn: "Open board ↗",
			linkedTaskCriteriaLabel: "Criteria",
			defaultPipelineLabel: "Default scenario (stages)",
			defaultPipelineAuto: "Not pinned (chosen per task / card)",
			openPipelinesBtn: "Scenarios ↗",
			applyModelAllBtn: "Apply this model to entire team",
			brokenAccountWarn: "Roles using deepseek-account often fail with [TRANSPORT]:",
			switchAccountRolesBtn: "⚡ Switch deepseek-account roles to",
			noModelsWarn: "No LLM models are configured in this profile yet. Configure a provider and model in Harness Settings before saving or publishing a team.",
			noModelsOption: "No models configured…",
			kanbanTitle: "Role-bound Kanban columns (status → role)",
			kanbanHint: "Moving a card into a column automatically activates its pinned role — reusing the role session, starting a fresh session, or sharing one card session.",
			kanbanOffBadge: "Standard columns",
			kanbanActiveBadge: "Active columns:",
			kanbanPreset4Btn: "✨ Preset: Analysis → Dev → Test → Review",
			kanbanAddColBtn: "+ Add column",
			kanbanClearBtn: "Disable role columns",
			kanbanColName: "Column / status",
			kanbanColRole: "Assigned role",
			kanbanColSession: "Session mode",
			kanbanSessionReuseRole: "💬 Reuse role session",
			kanbanSessionFresh: "🆕 Fresh session each entry",
			kanbanSessionReuseCard: "🔗 Shared card session",
			kanbanAutoStart: "Auto-start role on move",
			kanbanReadOnly: "Read-only",
			kanbanAutoAdvance: "Auto-advance on success",
			kanbanColPrompt: "Role instructions for this status (optional)",
			kanbanChanged: "Kanban columns",
			agentPresetLabel: "Role preset (skills & instructions)",
			agentPresetStandard: "Standard (no role preset)",
			agentPresetHint: "Optional per role: applies the selected agent preset (skills, MCPs, read-only guards) in the unified server session driver and scopes shared card sessions by preset.",
			agentPresetMissing: "not installed",
			new1cTeamBtn: "+ 1C team",
			restoreRevisionBtn: "↩ Restore draft from revision",
			restoreRevisionConfirm: "Replace current draft with this published revision?",
			archiveRevisionBtn: "Archive revision",
			unarchiveRevisionBtn: "Unarchive revision",
			prePublishCheckBtn: "Pre-publish check",
			prePublishOk: "✓ Ready to publish: roles, models, policy, and columns passed validation.",
			kanbanOverwriteConfirm: "Replace existing role kanban columns?",
			colMoveUpLabel: "Move column up",
			colMoveDownLabel: "Move column down",
			colRemoveLabel: "Remove column",
			capabilityHintRead: "Read/search only — files and commands blocked.",
			capabilityHintEdit: "Read + project file edit — shell commands disabled.",
			capabilityHintExec: "File edit + host commands (each command needs explicit approval)."
		},
		ru: {
			composition: "Состав",
			instructions: "Инструкции",
			rights: "Права",
			limits: "Лимиты",
			participants: "Участники",
			selectedParticipant: "Выбранный участник",
			noTools: "Без инструментов проекта",
			unsavedNewDraft: "Новый несохранённый черновик",
			savedUnpublished: "Черновик сохранён · не опубликован",
			matchesPublished: "Совпадает с последней публикацией",
			changesSincePublished: "Изменения с последней публикации",
			noChanges: "Нет изменений",
			firstPublication: "Ещё не опубликовано",
			compositionChanged: "Состав / модели",
			instructionsChanged: "Инструкции",
			rightsChanged: "Права",
			limitsChanged: "Лимиты",
			nameChanged: "Название",
			otherChanged: "Другие настройки",
			publicationHelp: "Нажмите «Сохранить и опубликовать», чтобы версия сразу стала доступна задачам и диспетчеру.",
			publishSavedOnlyHelp: "Публикует уже сохранённый черновик без новых правок — для правок используйте «Сохранить и опубликовать».",
			permissionsHelp: "Политика команды ограничивает инструменты участников. Расширение политики не включает инструменты автоматически; сужение убирает запрещённые инструменты.",
			inheritedTools: "Инструменты скопированы у выбранного участника; проверьте права перед публикацией.",
			legacyTokensHelp: "Токены на один ответ модели (maxTokens), а не бюджет всего запуска.",
			quotaHelp: "Общий бюджет входных и выходных токенов, контролируемый сервером между ходами и этапами; при превышении запуск завершается как budget_exceeded. Пусто — без общего лимита.",
			teamWipHelp: "Максимум одновременных запусков на команду (очередь FIFO). Действует едино на доске Studio, в чате и на внешней доске задач.",
			latestPublication: "Последняя публикация",
			technicalDetails: "Технические сведения",
			saveDraft: "Сохранить черновик",
			saveAndPublish: "Сохранить и опубликовать",
			gateScope: "Проверка гейтов",
			orchestratorScope: "Активный оркестратор",
			execScope: "Исполнение и тесты",
			editScope: "Правка файлов",
			readScope: "Чтение и план",
			policyAndQuota: "Политика безопасности и квота запуска",
			unsetQuota: "не задан",
			coordModeLabel: "Режим координатора",
			coordDisabledBanner: "Координатор отключён (none) — этапы конвейера выполняются напрямую без планирования, гейтов и синтеза лида.",
			coordPersonaLabel: "Профили координатора:",
			roleTitle: "Отображаемое название (необязательно)",
			memberTools: "Инструменты участника",
			memberToolsHint: "Нажимайте пиллы для включения/выключения. Инструменты с 🔒 открываются при смене политики ниже.",
			rolePresetsLabel: "Добавить роль по шаблону:",
			advancedLimits: "Дополнительные лимиты (сообщения, параллельность, попытки)",
			coordinatorCard: "Координатор",
			teamWipLimit: "Лимит WIP команды (параллельных задач)",
			teamWipUnlimited: "Без лимита",
			linkedTaskPendingTitle: "Команда создаётся под задачу",
			linkedTaskPendingHint: "Проверьте роли, инструменты и права ниже и нажмите «Сохранить и опубликовать» — команда автоматически привяжется к отложенной задаче без автозапуска.",
			linkedTaskBoundTitle: "Команда опубликована и подставлена в задачу",
			linkedTaskStartBtn: "▶ Запустить задачу сейчас",
			linkedTaskBackChatBtn: "← Вернуться в чат",
			linkedTaskOpenBoardBtn: "Открыть доску ↗",
			linkedTaskCriteriaLabel: "Критерии",
			defaultPipelineLabel: "Сценарий этапов по умолчанию",
			defaultPipelineAuto: "Не задан (выбирается на карточке / задаче)",
			openPipelinesBtn: "Сценарии ↗",
			applyModelAllBtn: "Применить эту модель ко всей команде",
			brokenAccountWarn: "У части участников выбран провайдер deepseek-account (часто падает с ошибкой транспорта [TRANSPORT]):",
			switchAccountRolesBtn: "⚡ Переключить их на",
			noModelsWarn: "В этом профиле пока не настроены модели LLM. Подключите провайдера и модель в настройках Harness перед сохранением или публикацией команды.",
			noModelsOption: "Модели не настроены…",
			kanbanTitle: "Канбан-статусы по ролям (колонка → роль)",
			kanbanHint: "При переводе карточки в колонку автоматически активируется закреплённая за ней роль — в сеансе роли, отдельным сеансом или в общем чате карточки.",
			kanbanOffBadge: "Стандартные колонки",
			kanbanActiveBadge: "Активно колонок:",
			kanbanPreset4Btn: "✨ Шаблон: Анализ → Разработка → Тестирование → Ревью",
			kanbanAddColBtn: "+ Добавить колонку",
			kanbanClearBtn: "Отключить ролевой канбан",
			kanbanColName: "Колонка / статус",
			kanbanColRole: "Закреплённая роль",
			kanbanColSession: "Режим сеанса",
			kanbanSessionReuseRole: "💬 Продолжать в сеансе роли",
			kanbanSessionFresh: "🆕 Отдельный новый сеанс",
			kanbanSessionReuseCard: "🔗 Общий сеанс карточки",
			kanbanAutoStart: "Автозапуск роли при входе",
			kanbanReadOnly: "Только чтение",
			kanbanAutoAdvance: "Автопереход дальше",
			kanbanColPrompt: "Инструкция для роли в этом статусе (необязательно)",
			kanbanChanged: "Канбан-колонки",
			agentPresetLabel: "Пресет роли (скиллы и инструкции)",
			agentPresetStandard: "Стандартный (без пресета)",
			agentPresetHint: "Настраивается отдельно для каждой роли: подключает скиллы, MCP и read-only ограничения выбранного пресета в едином серверном драйвере сессий и изолирует общую сессию по пресету.",
			agentPresetMissing: "не установлен",
			new1cTeamBtn: "+ 1С-команда",
			restoreRevisionBtn: "↩ Восстановить черновик из ревизии",
			restoreRevisionConfirm: "Заменить текущий черновик выбранной опубликованной ревизией?",
			archiveRevisionBtn: "Архивировать ревизию",
			unarchiveRevisionBtn: "Разархивировать ревизию",
			prePublishCheckBtn: "Проверить перед публикацией",
			prePublishOk: "✓ Готово к публикации: роли, модели, политика и колонки прошли проверку.",
			kanbanOverwriteConfirm: "Заменить текущие ролевые канбан-колонки?",
			colMoveUpLabel: "Переместить колонку выше",
			colMoveDownLabel: "Переместить колонку ниже",
			colRemoveLabel: "Удалить колонку",
			capabilityHintRead: "Только чтение/поиск — правка файлов и команды заблокированы.",
			capabilityHintEdit: "Чтение и правка файлов проекта — запуск команд отключён.",
			capabilityHintExec: "Правка файлов и команды хоста (каждая команда требует явного подтверждения)."
		}
	};
	const TOOLS = [
		"read",
		"glob",
		"grep",
		"write",
		"edit",
		"pwsh"
	];
	const allowed = (mode, tool) => allowedToolForPolicy(mode, tool);
	const canonical = (value) => JSON.stringify(value && typeof value === "object" ? Array.isArray(value) ? value.map((v) => JSON.parse(canonical(v))) : Object.fromEntries(Object.keys(value).sort().filter((k) => value[k] !== void 0).map((k) => [k, JSON.parse(canonical(value[k]))])) : value ?? null);
	function teamEditorChanges(team, published) {
		if (!published) return [];
		const members = (value) => [value.coordinator, ...value.roles ?? []];
		const composition = (value) => ({
			coordinatorMode: value.coordinatorMode ?? "gatekeeper",
			defaultPipelineId: value.defaultPipelineId ?? "",
			members: members(value).map(({ name, title, provider, model, reasoningEffort, agentPreset }) => ({
				name,
				title,
				provider,
				model,
				reasoningEffort,
				agentPreset: agentPreset ?? ""
			}))
		});
		const rights = (value) => ({
			policy: value.policy,
			tools: members(value).map((member) => member.tools)
		});
		const changes = [
			[
				"nameChanged",
				team.name,
				published.name
			],
			[
				"compositionChanged",
				composition(team),
				composition(published)
			],
			[
				"instructionsChanged",
				members(team).map((m) => m.prompt),
				members(published).map((m) => m.prompt)
			],
			[
				"rightsChanged",
				rights(team),
				rights(published)
			],
			[
				"limitsChanged",
				team.limits,
				published.limits
			],
			[
				"kanbanChanged",
				team.kanbanColumns ?? [],
				published.kanbanColumns ?? []
			]
		].filter(([, a, b]) => canonical(a) !== canonical(b)).map(([key]) => key);
		if (!changes.length && canonical(team) !== canonical(published)) changes.push("otherChanged");
		return changes;
	}
	function build1cTeamTemplate(data, { isRu = true } = {}) {
		const models = Array.isArray(data?.models) ? data.models : [];
		const flatRoutes = [];
		for (const p of models) for (const m of p?.models ?? []) flatRoutes.push({
			provider: p.id,
			model: m.id
		});
		const preferred = flatRoutes.find((r) => r.provider === "grandtrade" && r.model === "yandex-deepseek-flash") ?? flatRoutes.find((r) => r.provider !== "deepseek-account") ?? flatRoutes[0] ?? {
			provider: "",
			model: ""
		};
		const routeOnly = {
			provider: preferred.provider,
			model: preferred.model
		};
		const presetIds = new Set((Array.isArray(data?.agentPresets) ? data.agentPresets : []).map((p) => String(p?.id ?? "").trim()).filter(Boolean));
		const pickPreset = (id) => presetIds.has(id) ? { agentPreset: id } : {};
		return {
			name: isRu ? "Команда 1С (ГрандТрейд)" : "1C Team (GrandTrade)",
			coordinatorMode: "gatekeeper",
			defaultPipelineId: "preset:feature",
			coordinator: {
				name: "lead",
				title: isRu ? "Координатор 1С" : "1C Coordinator",
				...routeOnly,
				...pickPreset("gt-1c-lead-analyst"),
				tools: [
					"read",
					"glob",
					"grep"
				],
				prompt: "Координируй этапы 1С-задачи, проверяй полноту требований, соответствие критериям приёмки и выноси итоговый вердикт card_verdict."
			},
			roles: [
				{
					name: "analyst",
					title: isRu ? "Аналитик 1С" : "1C Analyst",
					...routeOnly,
					...pickPreset("gt-1c-analyst"),
					tools: [
						"read",
						"glob",
						"grep"
					],
					prompt: "Изучи постановку (Яндекс Трекер/Вики), проверь объекты метаданных в onec-lite и ИТС, подготовь детальный план доработки."
				},
				{
					name: "developer",
					title: isRu ? "Разработчик 1С" : "1C Developer",
					...routeOnly,
					...pickPreset("gt-1c-developer"),
					tools: [
						"read",
						"glob",
						"grep",
						"write",
						"edit"
					],
					prompt: "Реализуй доработку по плану, проверь BSL-код через check_bsl и соблюдай стандарты 1С/БСП."
				},
				{
					name: "reviewer",
					title: isRu ? "Ревьюер 1С" : "1C Reviewer",
					...routeOnly,
					...pickPreset("gt-1c-lead-dev"),
					tools: [
						"read",
						"glob",
						"grep"
					],
					prompt: "Проверь код по стандартам v8std, BSL LS и критериям приёмки; укажи критичные замечания или подтверди готовность."
				},
				{
					name: "qa",
					title: isRu ? "QA 1С" : "1C QA",
					...routeOnly,
					...pickPreset("gt-1c-qa"),
					tools: [
						"read",
						"glob",
						"grep"
					],
					prompt: "Составь сценарии проверки, проверь граничные случаи и зафиксируй результаты тестирования."
				}
			],
			limits: {
				maxSteps: 60,
				timeoutSeconds: 900,
				maxMessages: 40,
				maxParallel: 3,
				maxAttempts: 2,
				maxTokens: 16384,
				maxTotalTokens: 5e5
			},
			policy: { mode: "project-edit" }
		};
	}
	function createTeamEditor({ React, h, t, call, helpers }) {
		const { routes, clone, field, area, choose, button } = helpers;
		const isRu = () => t("lead") === "Координатор";
		const text = (key) => {
			const translated = t(key);
			if (translated !== key && translated != null) return translated;
			return (isRu() ? teamEditorText.ru[key] : teamEditorText.en[key]) ?? teamEditorText.en[key] ?? key;
		};
		return function TeamEditor({ data, record, setRecord, dirty, setDirty, busy, work, reload, onSaved, onPublished, linkedTask, onOpenPipelines, error = "" }) {
			const [selection, setSelection] = React.useState({
				id: record.id,
				index: -1
			});
			const [snapshotId, setSnapshotId] = React.useState("");
			const [preCheckReport, setPreCheckReport] = React.useState(null);
			const operation = React.useRef(false);
			const saveErrorRef = typeof React.useRef === "function" ? React.useRef(null) : { current: null };
			if (typeof React.useEffect === "function") React.useEffect(() => {
				if (error && saveErrorRef.current?.focus) saveErrorRef.current.focus();
			}, [error]);
			const confirmChoice = async (message, title = text("saveAndPublish")) => {
				if (typeof helpers.confirmAction === "function") return Boolean(await helpers.confirmAction({
					title,
					message
				}));
				const fn = typeof window !== "undefined" && typeof window?.confirm === "function" ? window.confirm : typeof globalThis.window?.confirm === "function" ? globalThis.window.confirm : null;
				return fn ? Boolean(fn(message)) : false;
			};
			const fireConfirm = (fn, syncGuard = false) => () => {
				const p = fn();
				const hasNative = (typeof document === "undefined" || typeof document?.createElement !== "function") && (typeof window !== "undefined" ? typeof window?.confirm === "function" : typeof globalThis.window?.confirm === "function");
				if (syncGuard || hasNative) return p;
			};
			const confirmTrusted = async () => {
				if (team.policy.mode !== "trusted-exec") return true;
				return confirmChoice(t("trustConfirm"), t("publish"));
			};
			const team = record.team;
			const coordMode = COORDINATOR_MODES.includes(team.coordinatorMode) ? team.coordinatorMode : "gatekeeper";
			const rawIndex = selection.id === record.id && selection.index < team.roles.length ? selection.index : coordMode === "none" ? 0 : -1;
			const index = coordMode === "none" && rawIndex === -1 ? 0 : rawIndex;
			const member = index === -1 ? team.coordinator : team.roles[index] ?? team.roles[0];
			const available = routes(data);
			const route = available.find((value) => value.provider === member.provider && value.model === member.model);
			const presetList = Array.isArray(data?.agentPresets) ? data.agentPresets : [];
			const presetById = new Map(presetList.map((p) => [String(p.id), p]));
			const published = (data.teamRevisions ?? []).filter((value) => value.draftId === record.id).sort((a, b) => b.revision - a.revision);
			const latest = published[0];
			const snapshot = published.find((value) => value.id === snapshotId) ?? latest;
			const changes = teamEditorChanges(team, latest?.team);
			const stateText = !record.id ? text("unsavedNewDraft") : dirty ? t("unsaved") : !latest || changes.length ? text("savedUnpublished") : text("matchesPublished");
			const patch = (values) => {
				if (busy || operation.current) return;
				setRecord({
					...record,
					team: {
						...team,
						...values
					}
				});
				setDirty(true);
			};
			const replaceMember = (next) => index === -1 ? patch({ coordinator: next }) : patch({ roles: team.roles.map((role, i) => i === index ? next : role) });
			const changeMember = (values) => replaceMember({
				...member,
				...values
			});
			const select = (i) => setSelection({
				id: record.id,
				index: i
			});
			const invoke = (action) => {
				if (busy || operation.current) return;
				operation.current = true;
				return work(async () => {
					try {
						return await action();
					} finally {
						operation.current = false;
					}
				});
			};
			const setCoordMode = (nextMode) => {
				if (busy || operation.current || !COORDINATOR_MODES.includes(nextMode)) return;
				patch({ coordinatorMode: nextMode });
				if (nextMode === "none" && index === -1) select(0);
				if (nextMode !== "none" && index !== -1 && team.roles.length === 0) select(-1);
			};
			const applyCoordPersona = (persona) => {
				if (busy || operation.current) return;
				const filteredTools = persona.tools.filter((tool) => allowed(team.policy.mode, tool));
				patch({ coordinator: {
					...team.coordinator,
					title: isRu() ? persona.titleRu : persona.labelEn,
					prompt: isRu() ? persona.promptRu : persona.promptEn ?? persona.promptRu,
					tools: filteredTools.length ? filteredTools : team.coordinator.tools
				} });
				select(-1);
			};
			const addRoleFromPreset = (preset) => {
				if (team.roles.length >= 8 || busy || operation.current) return;
				const used = /* @__PURE__ */ new Set(["lead", ...team.roles.map((r) => r.name)]);
				let slug = preset.name;
				let suffix = 2;
				while (used.has(slug)) slug = `${preset.name}-${suffix++}`;
				const baseRoute = available.find((value) => value.provider === member.provider && value.model === member.model) ? {
					provider: member.provider,
					model: member.model,
					...member.reasoningEffort ? { reasoningEffort: member.reasoningEffort } : {}
				} : {
					provider: team.coordinator.provider,
					model: team.coordinator.model
				};
				const newRole = {
					name: slug,
					title: isRu() ? preset.titleRu : preset.titleEn,
					...baseRoute,
					tools: preset.tools.filter((tool) => allowed(team.policy.mode, tool)),
					prompt: isRu() ? preset.promptRu : preset.promptEn ?? preset.promptRu
				};
				patch({ roles: [...team.roles, newRole] });
				select(team.roles.length);
			};
			const addCustomRole = () => {
				if (team.roles.length >= 8 || busy || operation.current) return;
				let n = team.roles.length + 1;
				while (team.roles.some((role) => role.name === `worker-${n}`)) n++;
				const source = clone(member);
				const baseRoute = available.find((value) => value.provider === source.provider && value.model === source.model) ? {
					provider: source.provider,
					model: source.model,
					...source.reasoningEffort ? { reasoningEffort: source.reasoningEffort } : {}
				} : {
					provider: team.coordinator.provider,
					model: team.coordinator.model
				};
				patch({ roles: [...team.roles, {
					name: `worker-${n}`,
					title: isRu() ? `Исполнитель ${n}` : `Worker ${n}`,
					...baseRoute,
					tools: (source.tools ?? []).filter((tool) => allowed(team.policy.mode, tool)),
					prompt: isRu() ? "Выполни свою часть задачи и зафиксируй конкретный результат." : "Complete your assigned part of the task and report clear results."
				}] });
				select(team.roles.length);
			};
			const coordMeta = COORDINATOR_MODE_PRESETS[coordMode] ?? COORDINATOR_MODE_PRESETS.gatekeeper;
			const builtinPipelineIds = new Set(BUILTIN_PIPELINES.map((p) => p.id));
			const seenWfDrafts = /* @__PURE__ */ new Set();
			const customWorkflowChoices = [...data.workflowRevisions ?? []].sort((a, b) => Number(b.revision ?? 0) - Number(a.revision ?? 0)).filter((rev) => {
				if (!rev?.id || !rev?.workflow || !rev.draftId) return false;
				if ([
					"builtin-self-test-flow",
					"builtin-coordination",
					"builtin-development"
				].includes(rev.draftId)) return false;
				if (presetIdForDraftId(rev.draftId) || seenWfDrafts.has(rev.draftId)) return false;
				seenWfDrafts.add(rev.draftId);
				return !builtinPipelineIds.has(rev.id);
			}).map((rev) => ({
				value: rev.id,
				label: rev.workflow.name || rev.id
			}));
			const pipelineChoices = [
				{
					value: "",
					label: text("defaultPipelineAuto")
				},
				...BUILTIN_PIPELINES.map((p) => ({
					value: p.id,
					label: localizedPipelineName(p, isRu())
				})),
				...customWorkflowChoices
			];
			const coordBar = h("section", {
				className: "card stack tsn-coord-mode-bar",
				"aria-label": text("coordModeLabel")
			}, h("div", { className: "row between" }, h("div", { className: "row" }, h("strong", null, text("coordModeLabel")), h("span", { className: `badge ${coordMode === "orchestrator" ? "badge-info" : coordMode === "gatekeeper" ? "badge-ok" : ""}` }, isRu() ? coordMeta.badgeRu : coordMeta.badgeEn)), h("div", {
				className: "tabs",
				role: "group",
				"aria-label": text("coordModeLabel")
			}, ...COORDINATOR_MODES.map((mode) => {
				const meta = COORDINATOR_MODE_PRESETS[mode];
				return button(`${mode === "orchestrator" ? "🎯 " : mode === "gatekeeper" ? "🛡 " : "⚡ "}${isRu() ? meta.titleRu : meta.titleEn}`, () => setCoordMode(mode), {
					key: mode,
					disabled: busy,
					className: coordMode === mode ? "selected" : "",
					"aria-pressed": coordMode === mode,
					"data-coord-mode": mode
				});
			}))), h("p", {
				className: "small muted",
				style: { margin: 0 }
			}, isRu() ? coordMeta.descRu : coordMeta.descEn), coordMode !== "none" && h("div", {
				className: "row",
				style: { gap: "6px" }
			}, h("span", { className: "small muted" }, text("coordPersonaLabel")), ...COORDINATOR_PERSONA_PRESETS.map((p) => button(isRu() ? p.labelRu : p.labelEn, () => applyCoordPersona(p), {
				key: p.id,
				disabled: busy,
				className: "tsn-pill-btn"
			}))), h("div", {
				className: "row",
				style: {
					gap: "8px",
					alignItems: "flex-end",
					flexWrap: "wrap"
				}
			}, h("div", { style: {
				flex: "1 1 260px",
				minWidth: "200px"
			} }, choose(text("defaultPipelineLabel"), team.defaultPipelineId || "", pipelineChoices, (nextPipeline) => {
				if (busy || operation.current) return;
				const nextTeam = { ...team };
				if (nextPipeline) nextTeam.defaultPipelineId = nextPipeline;
				else delete nextTeam.defaultPipelineId;
				setRecord({
					...record,
					team: nextTeam
				});
				setDirty(true);
			})), typeof onOpenPipelines === "function" && button(text("openPipelinesBtn"), onOpenPipelines, {
				disabled: busy,
				className: "tsn-pill-btn"
			})));
			const displayedMembers = [...coordMode === "none" ? [] : [{
				role: team.coordinator,
				i: -1
			}], ...team.roles.map((role, i) => ({
				role,
				i
			}))];
			const roster = h("section", {
				className: "card stack",
				"aria-label": text("participants")
			}, coordMode === "none" && h("div", {
				className: "tsn-callout small muted",
				"data-coord-disabled": "true"
			}, text("coordDisabledBanner")), h("div", { className: "team-roster tsn-role-matrix" }, ...displayedMembers.map(({ role, i }) => {
				const model = available.find((value) => value.provider === role.provider && value.model === role.model);
				const roleTools = Array.isArray(role.tools) ? role.tools : [];
				const scopeLabel = i === -1 ? coordMode === "orchestrator" ? text("orchestratorScope") : text("gateScope") : roleTools.includes("pwsh") ? text("execScope") : roleTools.some((tool) => tool === "write" || tool === "edit") ? text("editScope") : text("readScope");
				const modelLabel = `${model?.label ?? `${role.provider}: ${role.model}`}${role.reasoningEffort ? ` · ${role.reasoningEffort}` : ""}`;
				const displayHeading = i === -1 ? role.title ? `${text("coordinatorCard")} · ${role.title}` : t("lead") : role.title ? `${role.title} (${role.name})` : role.name;
				return h("button", {
					type: "button",
					key: i,
					className: `team-member tsn-role-card${index === i ? " active" : ""}`,
					"aria-pressed": index === i,
					"data-member-index": i,
					onClick: () => select(i)
				}, h("div", { className: "row between" }, h("div", { className: "row" }, h("strong", null, displayHeading), h("span", { className: `badge${i === -1 ? " badge-info" : roleTools.includes("pwsh") || roleTools.includes("write") ? " badge-ok" : ""}` }, scopeLabel), role.agentPreset && role.agentPreset !== "standard" && h("span", {
					className: "badge badge-info",
					"data-role-preset-badge": role.agentPreset
				}, `🧩 ${presetById.get(role.agentPreset)?.name ?? role.agentPreset}`)), h("span", { className: "badge" }, modelLabel)), h("div", { className: "tsn-tool-pills" }, ...TOOLS.map((tool) => {
					const has = roleTools.includes(tool);
					return h("span", {
						key: tool,
						className: `tsn-tool-pill${has ? tool === "pwsh" ? " warn" : " on" : ""}`
					}, has ? `✓ ${tool}` : tool);
				})), h("div", { className: "tsn-role-prompt-preview" }, (role.prompt || text("noTools")).slice(0, 220)));
			})), h("div", {
				className: "row between",
				style: {
					paddingTop: "4px",
					borderTop: "1px solid var(--dsw-alias-border-l1)"
				}
			}, h("div", {
				className: "row",
				style: { gap: "6px" }
			}, h("span", { className: "small muted" }, text("rolePresetsLabel")), ...ROLE_PRESETS.map((preset) => button(`+ ${isRu() ? preset.titleRu : preset.titleEn}`, () => addRoleFromPreset(preset), {
				key: preset.id,
				disabled: busy || team.roles.length >= 8,
				className: "tsn-pill-btn"
			})), button(t("addRole"), addCustomRole, {
				disabled: busy || team.roles.length >= 8,
				className: "tsn-pill-btn"
			})), h("span", { className: "badge" }, `${team.roles.length}/8`)));
			const selectedDisplayName = index === -1 ? member.title ? `${text("coordinatorCard")} · ${member.title}` : t("lead") : member.title ? `${member.title} (${member.name})` : member.name;
			const unifiedRoleEditor = h("section", {
				className: "card stack team-member-editor tsn-unified-role-editor",
				"aria-label": text("selectedParticipant")
			}, h("div", { className: "row between" }, h("h3", { style: { margin: 0 } }, `${text("selectedParticipant")}: ${selectedDisplayName}`), index !== -1 && button(t("remove"), () => {
				if (team.roles.length <= 1 || busy) return;
				const remaining = team.roles.filter((_, i) => i !== index);
				const nextCols = Array.isArray(team.kanbanColumns) ? team.kanbanColumns.map((c) => c.role === member.name ? {
					...c,
					role: remaining[0].name
				} : c) : void 0;
				patch({
					roles: remaining,
					...nextCols ? { kanbanColumns: nextCols } : {}
				});
				select(coordMode === "none" ? 0 : -1);
			}, {
				disabled: busy || team.roles.length <= 1,
				className: "danger"
			})), h("fieldset", {
				className: "team-editor-fields stack",
				disabled: busy
			}, h("div", { className: "tsn-grid-3" }, index !== -1 && field(t("roleName"), member.name, (name) => {
				const nextRoles = team.roles.map((r, i) => i === index ? {
					...r,
					name
				} : r);
				const nextCols = Array.isArray(team.kanbanColumns) && /^[a-z][a-z0-9-]{0,31}$/.test(name) ? team.kanbanColumns.map((c) => c.role === member.name ? {
					...c,
					role: name
				} : c) : void 0;
				patch({
					roles: nextRoles,
					...nextCols ? { kanbanColumns: nextCols } : {}
				});
			}), field(text("roleTitle"), member.title ?? "", (value) => {
				const next = { ...member };
				if (value) next.title = value;
				else delete next.title;
				replaceMember(next);
			}), choose(t("model"), JSON.stringify([member.provider, member.model]), available.map((value) => ({
				value: JSON.stringify([value.provider, value.model]),
				label: value.label
			})), (value) => {
				if (!value) return;
				const [provider, model] = JSON.parse(value);
				if (!available.some((item) => item.provider === provider && item.model === model)) return;
				const next = {
					...member,
					provider,
					model
				};
				delete next.reasoningEffort;
				replaceMember(next);
			}, available.length === 0 ? text("noModelsOption") : void 0), route?.reasoning?.efforts?.length > 0 && choose(t("effort"), member.reasoningEffort ?? "", route.reasoning.efforts.map((effort) => ({
				value: effort.id,
				label: effort.name ?? effort.id
			})), (value) => {
				if (value && !route.reasoning.efforts.some((effort) => effort.id === value)) return;
				const next = { ...member };
				if (value) next.reasoningEffort = value;
				else delete next.reasoningEffort;
				replaceMember(next);
			}, t("auto"))), h("div", { className: "row" }, button(text("applyModelAllBtn"), () => {
				if (busy || operation.current) return;
				const clean = (r) => {
					const next = {
						...r,
						provider: member.provider,
						model: member.model
					};
					delete next.reasoningEffort;
					return next;
				};
				patch({
					coordinator: clean(team.coordinator),
					roles: team.roles.map(clean)
				});
			}, {
				disabled: busy || [team.coordinator, ...team.roles].every((r) => r.provider === member.provider && r.model === member.model),
				className: "tsn-pill-btn",
				"data-apply-model-all": "true"
			})), (() => {
				const curPreset = member.agentPreset && member.agentPreset !== "standard" ? member.agentPreset : "";
				const presetChoices = [
					{
						value: "",
						label: text("agentPresetStandard")
					},
					...presetList.filter((p) => p?.id && p.id !== "standard").map((p) => ({
						value: p.id,
						label: p.name && p.name !== p.id ? `${p.name} (${p.id})` : p.id
					})),
					...curPreset && !presetById.has(curPreset) ? [{
						value: curPreset,
						label: `${curPreset} (${text("agentPresetMissing")})`
					}] : []
				];
				return h("div", {
					className: "stack",
					style: { gap: "4px" }
				}, h("label", null, text("agentPresetLabel"), h("select", {
					"data-role-preset-select": "true",
					value: curPreset,
					onChange: (event) => {
						const val = String(event.target.value ?? "").trim();
						const next = { ...member };
						if (!val || val === "standard") delete next.agentPreset;
						else next.agentPreset = val;
						replaceMember(next);
					}
				}, ...presetChoices.map((choice) => h("option", {
					key: choice.value,
					value: choice.value
				}, choice.label)))), h("span", { className: "small muted" }, text("agentPresetHint")));
			})(), h("div", {
				className: "stack",
				style: { gap: "6px" }
			}, h("div", { className: "row between" }, h("span", { className: "small muted" }, text("memberTools")), h("span", { className: "small muted" }, text("memberToolsHint"))), h("div", { className: "tsn-tool-pills" }, ...TOOLS.map((tool) => {
				const canUse = allowed(team.policy.mode, tool);
				const checked = (member.tools ?? []).includes(tool);
				return button(canUse ? checked ? `✓ ${tool}` : tool : `🔒 ${tool}`, () => {
					if (!canUse || busy) return;
					changeMember({ tools: checked ? (member.tools ?? []).filter((value) => value !== tool) : [.../* @__PURE__ */ new Set([...member.tools ?? [], tool])] });
				}, {
					key: tool,
					disabled: busy || !canUse,
					"data-tool-toggle": tool,
					"aria-pressed": checked,
					className: `tsn-tool-toggle${checked ? tool === "pwsh" ? " warn" : " on" : ""}`
				});
			}))), area(t("prompt"), member.prompt, (prompt) => changeMember({ prompt }), {
				rows: 7,
				className: "team-prompt-unified",
				spellCheck: false
			})));
			const policyAndLimitsCard = h("section", {
				className: "card stack team-limits tsn-policy-quota-bar-v2",
				"aria-label": text("limits")
			}, h("div", { className: "row between" }, h("strong", null, text("policyAndQuota")), h("span", { className: `badge ${team.policy.mode === "trusted-exec" ? "badge-danger" : team.policy.mode === "project-edit" ? "badge-warn" : "badge-info"}` }, team.policy.mode === "trusted-exec" ? t("trusted") : team.policy.mode === "project-edit" ? t("projectEdit") : t("analysis"))), h("fieldset", {
				className: "team-editor-fields stack",
				disabled: busy
			}, choose(t("policy"), team.policy.mode, [
				{
					value: "analysis",
					label: t("analysis")
				},
				{
					value: "project-edit",
					label: t("projectEdit")
				},
				{
					value: "trusted-exec",
					label: t("trusted")
				}
			], (mode) => {
				if (![
					"analysis",
					"project-edit",
					"trusted-exec"
				].includes(mode)) return;
				const restrict = (role) => ({
					...role,
					tools: (role.tools ?? []).filter((tool) => allowed(mode, tool))
				});
				patch({
					policy: {
						...team.policy,
						mode
					},
					coordinator: restrict(team.coordinator),
					roles: team.roles.map(restrict)
				});
			}), h("p", {
				className: "small muted",
				style: { margin: 0 }
			}, text("permissionsHelp")), h("div", {
				className: "badge",
				"data-policy-capability-hint": team.policy.mode,
				style: { alignSelf: "flex-start" }
			}, team.policy.mode === "trusted-exec" ? text("capabilityHintExec") : team.policy.mode === "project-edit" ? text("capabilityHintEdit") : text("capabilityHintRead")), team.policy.mode !== "analysis" && h("p", {
				className: team.policy.mode === "trusted-exec" ? "error small" : "muted small",
				style: { margin: 0 }
			}, t("policyWarning")), h("div", { className: "limits" }, h("label", null, t("maxTotalTokens"), h("input", {
				type: "number",
				min: 1,
				max: 32e6,
				step: 1,
				value: team.limits.maxTotalTokens ?? "",
				onChange: (event) => {
					const limits = { ...team.limits };
					if (event.target.value === "") delete limits.maxTotalTokens;
					else limits.maxTotalTokens = Number(event.target.value);
					patch({ limits });
				}
			})), h("label", null, text("teamWipLimit"), h("input", {
				type: "number",
				min: 1,
				max: 32,
				step: 1,
				placeholder: text("teamWipUnlimited"),
				"data-team-wip-input": "true",
				value: team.limits.maxConcurrentTasks ?? "",
				onChange: (event) => {
					const limits = { ...team.limits };
					const raw = event.target.value;
					const num = Number(raw);
					if (raw === "" || !Number.isFinite(num) || num < 1) delete limits.maxConcurrentTasks;
					else limits.maxConcurrentTasks = Math.max(1, Math.min(32, Math.trunc(num)));
					patch({ limits });
				}
			})), ...[
				"maxSteps",
				"timeoutSeconds",
				"maxTokens"
			].map((key) => h("div", { key }, field(t(key), team.limits[key], (value) => patch({ limits: {
				...team.limits,
				[key]: value
			} }), {
				type: "number",
				min: 1
			})))), h("p", {
				className: "small muted",
				style: { margin: 0 }
			}, text("quotaHelp")), h("p", {
				className: "small muted",
				style: { margin: 0 }
			}, text("teamWipHelp")), h("details", null, h("summary", { className: "small muted" }, text("advancedLimits")), h("div", {
				className: "limits",
				style: { marginTop: "8px" }
			}, ...[
				"maxMessages",
				"maxParallel",
				"maxAttempts"
			].map((key) => h("div", { key }, field(t(key), team.limits[key], (value) => patch({ limits: {
				...team.limits,
				[key]: value
			} }), {
				type: "number",
				min: key === "maxMessages" ? 0 : 1
			})))), h("p", { className: "small muted" }, text("legacyTokensHelp"))), team.policy.mode === "analysis" && !team.limits.maxTotalTokens && h("p", {
				className: "error small",
				style: { margin: 0 }
			}, t("totalTokenMissing"))));
			const linkedTaskBanner = linkedTask && h("section", {
				className: `card stack tsn-linked-task ${linkedTask.boundTeamRevisionId ? "ok" : "pending"}`,
				"data-team-linked-task": linkedTask.boundTeamRevisionId ? "bound" : "pending"
			}, h("div", { className: "row between" }, h("div", { className: "row" }, h("span", { className: `badge ${linkedTask.boundTeamRevisionId ? "badge-ok" : "badge-info"}` }, linkedTask.boundTeamRevisionId ? `✓ ${text("linkedTaskBoundTitle")}` : `📌 ${text("linkedTaskPendingTitle")}`), h("strong", null, linkedTask.title || t("task"))), h("div", { className: "row" }, linkedTask.boundTeamRevisionId && linkedTask.onStartTask && button(text("linkedTaskStartBtn"), linkedTask.onStartTask, {
				disabled: busy,
				className: "primary",
				"data-linked-task-start": "true"
			}), linkedTask.onOpenBoard && button(text("linkedTaskOpenBoardBtn"), linkedTask.onOpenBoard, { disabled: busy }), linkedTask.onReturnToChat && button(text("linkedTaskBackChatBtn"), linkedTask.onReturnToChat, { disabled: busy }))), linkedTask.description && h("div", {
				className: "small",
				style: {
					whiteSpace: "pre-wrap",
					maxHeight: "110px",
					overflow: "auto",
					opacity: .9
				}
			}, linkedTask.description), linkedTask.criteria && h("div", { className: "small muted" }, `${text("linkedTaskCriteriaLabel")}: ${linkedTask.criteria}`), !linkedTask.boundTeamRevisionId && h("div", { className: "small muted" }, text("linkedTaskPendingHint")));
			const noModelsBanner = available.length === 0 && h("section", {
				className: "card tsn-triage-card warn",
				"data-no-models-warning": "true"
			}, h("span", { className: "small" }, `⚠ ${text("noModelsWarn")}`));
			const deepseekAccountMembers = [team.coordinator, ...team.roles].filter((r) => r.provider === "deepseek-account");
			const workingFallback = team.coordinator.provider !== "deepseek-account" && available.find((a) => a.provider === team.coordinator.provider && a.model === team.coordinator.model) || available.find((a) => a.provider !== "deepseek-account") || null;
			const brokenAccountBanner = deepseekAccountMembers.length > 0 && workingFallback && h("section", {
				className: "card stack tsn-triage-card warn",
				"data-broken-route-warning": "true"
			}, h("div", { className: "row between" }, h("span", { className: "small" }, `${text("brokenAccountWarn")} ${deepseekAccountMembers.map((r) => r.name).join(", ")}`), button(`${text("switchAccountRolesBtn")} ${workingFallback.label}`, () => {
				if (busy || operation.current) return;
				const fixMember = (r) => {
					if (r.provider !== "deepseek-account") return r;
					const next = {
						...r,
						provider: workingFallback.provider,
						model: workingFallback.model
					};
					delete next.reasoningEffort;
					return next;
				};
				patch({
					coordinator: fixMember(team.coordinator),
					roles: team.roles.map(fixMember)
				});
			}, {
				disabled: busy,
				className: "primary",
				"data-fix-account-routes": "true"
			})));
			const kanbanCols = Array.isArray(team.kanbanColumns) ? team.kanbanColumns : [];
			const kanbanRoleChoices = [...coordMode === "none" ? [] : [{
				value: "lead",
				label: team.coordinator.title ? `${team.coordinator.title} (lead)` : "lead"
			}], ...team.roles.map((r) => ({
				value: r.name,
				label: r.title ? `${r.title} (${r.name})` : r.name
			}))];
			const updateKanbanCols = (nextCols) => {
				if (busy || operation.current) return;
				if (!nextCols || nextCols.length === 0) {
					const nextTeam = { ...team };
					delete nextTeam.kanbanColumns;
					setRecord({
						...record,
						team: nextTeam
					});
					setDirty(true);
					return;
				}
				patch({ kanbanColumns: nextCols });
			};
			const apply4StageKanbanPreset = () => {
				if (busy || operation.current) return;
				const workingRoute = available.find((v) => v.provider !== "deepseek-account" && v.provider === team.coordinator.provider && v.model === team.coordinator.model) || available.find((v) => v.provider !== "deepseek-account") || {
					provider: team.coordinator.provider,
					model: team.coordinator.model
				};
				const baseRoute = {
					provider: workingRoute.provider,
					model: workingRoute.model,
					...workingRoute.reasoningEffort ? { reasoningEffort: workingRoute.reasoningEffort } : {}
				};
				const nextRoles = clone(team.roles);
				const ensureRole = (aliases, spec) => {
					const existing = nextRoles.find((r) => aliases.includes(r.name.toLowerCase()));
					if (existing) return existing.name;
					if (nextRoles.length < 8) {
						let name = spec.name;
						let s = 2;
						while (name === "lead" || nextRoles.some((r) => r.name === name)) name = `${spec.name}-${s++}`;
						nextRoles.push({
							name,
							title: isRu() ? spec.titleRu : spec.titleEn,
							...baseRoute,
							tools: spec.tools.filter((tool) => allowed(team.policy.mode, tool)),
							prompt: spec.promptRu
						});
						return name;
					}
					return nextRoles[0]?.name || "lead";
				};
				const ru = isRu();
				const analystRole = ensureRole([
					"analyst",
					"researcher",
					"planner"
				], {
					name: "analyst",
					titleRu: "Аналитик",
					titleEn: "Analyst",
					tools: [
						"read",
						"glob",
						"grep"
					],
					promptRu: ru ? "Исследуй задачу и кодовую базу (без правки файлов). Выдели ключевые модули, пути к файлам и план реализации." : "Explore the task and codebase (read-only). Identify key modules, file paths, and an implementation plan."
				});
				const devRole = ensureRole([
					"developer",
					"coder",
					"executor",
					"engineer"
				], {
					name: "developer",
					titleRu: "Разработчик",
					titleEn: "Developer",
					tools: [
						"read",
						"glob",
						"grep",
						"write",
						"edit"
					],
					promptRu: ru ? "Реализуй задачу по согласованному плану, опираясь на результаты анализа. Опиши изменённые файлы." : "Implement the task following the agreed plan and analysis findings. Summarize all modified files."
				});
				const testRole = ensureRole([
					"tester",
					"qa",
					"verifier"
				], {
					name: "tester",
					titleRu: "Тестировщик",
					titleEn: "Tester",
					tools: [
						"read",
						"glob",
						"grep",
						"pwsh"
					],
					promptRu: ru ? "Проверь работу решения, прогони тесты и граничные случаи, зафиксируй реальные результаты проверок." : "Verify the solution, run tests and edge cases, and record actual verification results."
				});
				const revRole = ensureRole([
					"reviewer",
					"auditor",
					"critic"
				], {
					name: "reviewer",
					titleRu: "Ревьюер",
					titleEn: "Reviewer",
					tools: [
						"read",
						"glob",
						"grep"
					],
					promptRu: ru ? "Проведи финальное ревью кода и тестов на соответствие критериям приёмки." : "Perform a final code and test review against acceptance criteria."
				});
				patch({
					roles: nextRoles,
					kanbanColumns: [
						{
							id: "analysis",
							title: ru ? "Анализ" : "Analysis",
							role: analystRole,
							readOnly: true,
							autoStart: true,
							sessionMode: "reuse_role",
							autoAdvance: false,
							prompt: ru ? "Проведи анализ задачи и кодовой базы (только чтение). Зафиксируй найденные модули, риски и план изменений." : "Analyze the task and codebase (read-only). Record key modules, risks, and proposed changes."
						},
						{
							id: "develop",
							title: ru ? "Разработка" : "Development",
							role: devRole,
							readOnly: false,
							autoStart: true,
							sessionMode: "reuse_role",
							autoAdvance: false,
							prompt: ru ? "Реализуй изменения согласно постановке и выводам анализа. Опиши внесённые правки." : "Implement changes per the task description and analysis findings. Summarize edits."
						},
						{
							id: "testing",
							title: ru ? "Тестирование" : "Testing",
							role: testRole,
							readOnly: false,
							autoStart: true,
							sessionMode: "fresh",
							autoAdvance: false,
							prompt: ru ? "Проверь работу решения и граничные случаи (отдельным независимым сеансом). Зафиксируй результаты проверок." : "Verify the solution and edge cases in an independent fresh session. Report check outputs."
						},
						{
							id: "code-review",
							title: ru ? "Ревью" : "Review",
							role: revRole,
							readOnly: true,
							autoStart: true,
							sessionMode: "reuse_role",
							autoAdvance: false,
							prompt: ru ? "Проведи финальное код-ревью изменений по критериям приёмки (только чтение)." : "Perform final read-only code review against acceptance criteria."
						}
					]
				});
			};
			const addKanbanColumn = () => {
				if (busy || operation.current || kanbanCols.length >= 12) return;
				const reserved = /* @__PURE__ */ new Set([
					"backlog",
					"ready",
					"running",
					"review",
					"done",
					"blocked",
					...kanbanCols.map((c) => c.id)
				]);
				let n = kanbanCols.length + 1;
				let id = `stage-${n}`;
				while (reserved.has(id)) id = `stage-${++n}`;
				const defaultRole = team.roles[0]?.name || "lead";
				updateKanbanCols([...kanbanCols, {
					id,
					title: `${isRu() ? "Стадия" : "Stage"} ${kanbanCols.length + 1}`,
					role: defaultRole,
					readOnly: false,
					autoStart: true,
					sessionMode: "reuse_role",
					autoAdvance: false
				}]);
			};
			const kanbanCard = h("section", {
				className: "card stack",
				"data-kanban-columns-editor": "true",
				"aria-label": text("kanbanTitle")
			}, h("div", { className: "row between" }, h("div", { className: "row" }, h("strong", null, text("kanbanTitle")), h("span", { className: `badge ${kanbanCols.length > 0 ? "badge-ok" : ""}` }, kanbanCols.length > 0 ? `${text("kanbanActiveBadge")} ${kanbanCols.length}` : text("kanbanOffBadge"))), h("div", { className: "row" }, button(text("kanbanPreset4Btn"), fireConfirm(async () => {
				if (kanbanCols.length > 0 && !await confirmChoice(text("kanbanOverwriteConfirm"), text("kanbanTitle"))) return;
				apply4StageKanbanPreset();
			}, kanbanCols.length === 0), {
				disabled: busy,
				className: "tsn-pill-btn",
				"data-kanban-preset-4": "true"
			}), button(text("kanbanAddColBtn"), addKanbanColumn, {
				disabled: busy || kanbanCols.length >= 12,
				className: "tsn-pill-btn",
				"data-kanban-add-col": "true"
			}), kanbanCols.length > 0 && button(text("kanbanClearBtn"), fireConfirm(async () => {
				if (!await confirmChoice(text("kanbanOverwriteConfirm"), text("kanbanTitle"))) return;
				updateKanbanCols([]);
			}), {
				disabled: busy,
				className: "tsn-pill-btn danger",
				"data-kanban-clear": "true"
			}))), h("p", {
				className: "small muted",
				style: { margin: 0 }
			}, text("kanbanHint")), kanbanCols.length > 0 && h("div", {
				className: "stack",
				style: { gap: "8px" }
			}, ...kanbanCols.map((col, idx) => h("div", {
				key: col.id,
				"data-kanban-col-row": col.id,
				className: "tsn-triage-card stack",
				style: { gap: "8px" }
			}, h("div", { className: "row between" }, h("div", { className: "row" }, h("span", { className: "badge badge-info" }, `${idx + 1}. ${col.id}`), h("strong", null, `${col.title} → ${col.role}`)), h("div", { className: "row" }, button("↑", () => {
				if (idx === 0) return;
				const copy = [...kanbanCols];
				[copy[idx - 1], copy[idx]] = [copy[idx], copy[idx - 1]];
				updateKanbanCols(copy);
			}, {
				disabled: busy || idx === 0,
				className: "tsn-pill-btn",
				"aria-label": text("colMoveUpLabel")
			}), button("↓", () => {
				if (idx === kanbanCols.length - 1) return;
				const copy = [...kanbanCols];
				[copy[idx], copy[idx + 1]] = [copy[idx + 1], copy[idx]];
				updateKanbanCols(copy);
			}, {
				disabled: busy || idx === kanbanCols.length - 1,
				className: "tsn-pill-btn",
				"aria-label": text("colMoveDownLabel")
			}), button("✕", () => updateKanbanCols(kanbanCols.filter((_, i) => i !== idx)), {
				disabled: busy,
				className: "tsn-pill-btn danger",
				"aria-label": text("colRemoveLabel")
			}))), h("div", { className: "tsn-grid-3" }, field(text("kanbanColName"), col.title, (title) => updateKanbanCols(kanbanCols.map((c, i) => i === idx ? {
				...c,
				title
			} : c))), choose(text("kanbanColRole"), col.role, kanbanRoleChoices, (role) => role && updateKanbanCols(kanbanCols.map((c, i) => i === idx ? {
				...c,
				role
			} : c))), choose(text("kanbanColSession"), col.sessionMode || "reuse_role", [
				{
					value: "reuse_role",
					label: text("kanbanSessionReuseRole")
				},
				{
					value: "fresh",
					label: text("kanbanSessionFresh")
				},
				{
					value: "reuse_card",
					label: text("kanbanSessionReuseCard")
				}
			], (sessionMode) => sessionMode && updateKanbanCols(kanbanCols.map((c, i) => i === idx ? {
				...c,
				sessionMode
			} : c)))), h("div", { className: "row" }, h("label", {
				className: "check",
				style: { margin: 0 }
			}, h("input", {
				type: "checkbox",
				checked: col.autoStart !== false,
				onChange: (e) => updateKanbanCols(kanbanCols.map((c, i) => i === idx ? {
					...c,
					autoStart: e.target.checked
				} : c))
			}), text("kanbanAutoStart")), h("label", {
				className: "check",
				style: { margin: 0 }
			}, h("input", {
				type: "checkbox",
				checked: Boolean(col.readOnly),
				onChange: (e) => updateKanbanCols(kanbanCols.map((c, i) => i === idx ? {
					...c,
					readOnly: e.target.checked
				} : c))
			}), text("kanbanReadOnly")), h("label", {
				className: "check",
				style: { margin: 0 }
			}, h("input", {
				type: "checkbox",
				checked: Boolean(col.autoAdvance),
				onChange: (e) => updateKanbanCols(kanbanCols.map((c, i) => i === idx ? {
					...c,
					autoAdvance: e.target.checked
				} : c))
			}), text("kanbanAutoAdvance"))), field(text("kanbanColPrompt"), col.prompt ?? "", (prompt) => updateKanbanCols(kanbanCols.map((c, i) => i === idx ? prompt ? {
				...c,
				prompt
			} : (({ prompt: _p, ...rest }) => rest)(c) : c)))))));
			const runPrePublishCheck = () => {
				const issues = [];
				if (!String(team.name ?? "").trim()) issues.push(isRu() ? "Не задано название команды." : "Team name is empty.");
				const members = coordMode === "none" ? team.roles : [team.coordinator, ...team.roles];
				if (members.length === 0) issues.push(isRu() ? "В команде должен быть хотя бы один участник." : "Team needs at least one member.");
				for (const m of members) {
					if (!String(m.prompt ?? "").trim()) issues.push(isRu() ? `Пустая инструкция у участника "${m.name}".` : `Member "${m.name}" has an empty prompt.`);
					if (m.provider === "deepseek-account") issues.push(isRu() ? `Участник "${m.name}" использует проблемный deepseek-account.` : `Member "${m.name}" uses deepseek-account.`);
					if (available.length > 0 && !available.some((r) => r.provider === m.provider && r.model === m.model)) issues.push(isRu() ? `Модель ${m.provider}:${m.model} у "${m.name}" отсутствует в списке доступных.` : `Model ${m.provider}:${m.model} for "${m.name}" is unavailable.`);
				}
				const roleSet = /* @__PURE__ */ new Set([...coordMode === "none" ? [] : ["lead"], ...team.roles.map((r) => r.name)]);
				for (const col of kanbanCols) if (!roleSet.has(col.role)) issues.push(isRu() ? `Колонка "${col.title}" ссылается на отсутствующую роль "${col.role}".` : `Column "${col.title}" references missing role "${col.role}".`);
				if (team.policy.mode === "analysis" && !team.limits?.maxTotalTokens) issues.push(t("totalTokenMissing"));
				setPreCheckReport({
					ok: issues.length === 0,
					issues
				});
			};
			return h("div", {
				className: "stack team-editor",
				"data-definition-kind": "team"
			}, linkedTaskBanner, h("section", { className: "card stack team-editor-header" }, h("div", {
				className: "row between",
				style: { alignItems: "flex-end" }
			}, h("div", { style: {
				flex: "1 1 260px",
				minWidth: "200px"
			} }, field(t("name"), team.name, (name) => patch({ name }))), h("div", { className: "row" }, h("span", { className: "badge" }, `${t("draftRevision")}${record.revision ?? 0}`), h("span", { className: latest ? "badge badge-ok" : "badge" }, latest ? `${text("latestPublication")} · ${t("publishedRevision")}${latest.revision}` : text("firstPublication")), h("span", {
				role: "status",
				className: `badge ${dirty ? "badge-warn" : !latest || changes.length ? "badge-info" : "badge-ok"}`,
				"data-team-save-state": dirty ? "unsaved" : !latest || changes.length ? "unpublished" : "published"
			}, stateText))), latest && h("p", {
				className: "small muted",
				style: { margin: 0 },
				"data-team-changes": true
			}, `${text("changesSincePublished")}: ${changes.length ? changes.map(text).join(", ") : text("noChanges")}`), h("details", { style: { margin: 0 } }, h("summary", { className: "small muted" }, text("technicalDetails")), snapshot && choose(t("publishedSnapshot"), snapshot.id, published.map((value) => ({
				value: value.id,
				label: `${value.team.name} · ${t("publishedRevision")}${value.revision}${value.archived ? " (archived)" : ""}`
			})), setSnapshotId), snapshot && record.id && h("div", {
				className: "row",
				style: { margin: "6px 0" }
			}, button(text("restoreRevisionBtn"), fireConfirm(async () => {
				if (!await confirmChoice(text("restoreRevisionConfirm"), text("restoreRevisionBtn"))) return;
				return invoke(async () => {
					const restored = await call("restore_team_revision", {
						id: record.id,
						revisionId: snapshot.id,
						expectedRevision: record.revision ?? 0
					});
					setRecord(restored);
					setDirty(false);
					await reload();
					onSaved?.(restored);
					return t("saved");
				});
			}), {
				disabled: busy,
				className: "tsn-pill-btn",
				"data-restore-team-revision": snapshot.id
			}), button(snapshot.archived ? text("unarchiveRevisionBtn") : text("archiveRevisionBtn"), () => invoke(async () => {
				await call("archive_team_revision", {
					id: snapshot.id,
					archived: !snapshot.archived
				});
				await reload();
				return t("saved");
			}), {
				disabled: busy,
				className: "tsn-pill-btn",
				"data-archive-team-revision": snapshot.id
			})), h("pre", null, JSON.stringify({
				draftId: record.id,
				revision: record.revision,
				published: snapshot
			}, null, 2)))), h("div", {
				className: "team-save-bar row between",
				style: {
					position: "sticky",
					top: 0,
					zIndex: 2
				},
				"aria-label": text("saveAndPublish")
			}, h("span", { className: "small muted" }, text("publicationHelp")), h("div", { className: "row" }, button(text("prePublishCheckBtn"), runPrePublishCheck, {
				disabled: busy,
				className: "tsn-pill-btn",
				"data-pre-publish-check": "true"
			}), button(text("saveDraft"), () => invoke(async () => {
				const saved = await call("save_draft", {
					...record.id ? { id: record.id } : {},
					expectedRevision: record.revision ?? 0,
					team
				});
				setRecord(saved);
				setDirty(false);
				await reload();
				onSaved?.(saved);
				return t("saved");
			}), { disabled: busy }), button(text("saveAndPublish"), fireConfirm(async () => {
				if (busy || !dirty && !!latest && !changes.length || operation.current) return;
				if (!await confirmTrusted()) return;
				return invoke(async () => {
					let current = record;
					if (dirty || !current?.id) {
						current = await call("save_draft", {
							...current?.id ? { id: current.id } : {},
							expectedRevision: current?.revision ?? 0,
							team
						});
						setRecord(current);
						setDirty(false);
						onSaved?.(current);
					}
					const pub = await call("publish", {
						id: current.id,
						expectedRevision: current.revision
					});
					await reload();
					await onPublished?.(pub, current);
					return t("published");
				});
			}, team.policy.mode !== "trusted-exec"), {
				disabled: busy || !dirty && !!latest && !changes.length,
				className: "primary"
			}), button(t("publish"), fireConfirm(async () => {
				if (busy || dirty || !record.id || operation.current) return;
				if (!await confirmTrusted()) return;
				return invoke(async () => {
					const pub = await call("publish", {
						id: record.id,
						expectedRevision: record.revision
					});
					await reload();
					await onPublished?.(pub, record);
					return t("published");
				});
			}, team.policy.mode !== "trusted-exec"), {
				disabled: busy || dirty || !record.id,
				title: text("publishSavedOnlyHelp")
			})), preCheckReport && h("div", {
				role: "status",
				className: `tsn-triage-card ${preCheckReport.ok ? "ok" : "warn"}`,
				"data-pre-publish-result": preCheckReport.ok ? "ok" : "issues",
				style: {
					flexBasis: "100%",
					padding: "6px 10px",
					margin: 0
				}
			}, preCheckReport.ok ? h("p", {
				className: "small",
				style: { margin: 0 }
			}, text("prePublishOk")) : h("ul", {
				className: "small",
				style: {
					margin: 0,
					paddingLeft: "18px"
				}
			}, ...preCheckReport.issues.map((msg, i) => h("li", { key: i }, msg)))), error && h("div", {
				ref: saveErrorRef,
				tabIndex: -1,
				role: "alert",
				className: "tsn-triage-card err",
				"data-team-save-error": "true",
				style: {
					flexBasis: "100%",
					padding: "6px 10px",
					maxHeight: "110px",
					overflow: "auto",
					margin: 0
				}
			}, h("p", {
				className: "error small",
				style: { margin: 0 }
			}, error))), noModelsBanner, brokenAccountBanner, coordBar, kanbanCard, roster, unifiedRoleEditor, policyAndLimitsCard);
		};
	}
	//#endregion
	//#region client-detail-drawer.js
	const drawerText = {
		en: { drawerClose: "Close details" },
		ru: { drawerClose: "Закрыть подробности" }
	};
	let headingSequence = 0;
	const focusSelector = "a[href],area[href],button,input,select,textarea,iframe,object,embed,[contenteditable],[tabindex],audio[controls],video[controls],summary";
	function tabStops(dialog) {
		const view = dialog.ownerDocument.defaultView;
		return Array.from(dialog.querySelectorAll(focusSelector)).filter((node) => {
			if (node.tabIndex < 0 || node.disabled || node.matches?.(":disabled") || node.closest("[hidden],[inert]")) return false;
			const style = view?.getComputedStyle?.(node);
			return node.getClientRects().length > 0 && style?.visibility !== "hidden" && style?.visibility !== "collapse";
		}).map((node, index) => ({
			node,
			index
		})).sort((a, b) => (a.node.tabIndex > 0 ? a.node.tabIndex : Infinity) - (b.node.tabIndex > 0 ? b.node.tabIndex : Infinity) || a.index - b.index).map((entry) => entry.node);
	}
	function createDetailDrawer({ React, h, t }) {
		const label = (key) => {
			const value = t?.(key);
			return value && value !== key ? value : drawerText.en[key];
		};
		return function DetailDrawer({ open, title, onClose, children, returnFocus }) {
			const dialogRef = React.useRef(null);
			const headingRef = React.useRef(null);
			const headingId = React.useRef(null);
			if (!headingId.current) headingId.current = `team-studio-detail-heading-${++headingSequence}`;
			const latest = React.useRef(null);
			latest.current = {
				onClose,
				returnFocus
			};
			const requestClose = () => latest.current.onClose?.();
			React.useEffect(() => {
				if (!open || !dialogRef.current) return;
				const dialog = dialogRef.current;
				const doc = dialog.ownerDocument;
				const previous = doc.activeElement;
				const focusHeading = () => (headingRef.current ?? dialog).focus();
				focusHeading();
				function keydown(event) {
					if (event.defaultPrevented) return;
					if (event.key === "Escape") {
						event.preventDefault();
						requestClose();
					} else if (event.key === "Tab") {
						const stops = tabStops(dialog);
						const index = stops.indexOf(doc.activeElement);
						event.preventDefault();
						if (!stops.length) {
							focusHeading();
							return;
						}
						stops[index < 0 ? event.shiftKey ? stops.length - 1 : 0 : (index + (event.shiftKey ? -1 : 1) + stops.length) % stops.length].focus();
					}
				}
				doc.addEventListener("keydown", keydown, false);
				return () => {
					doc.removeEventListener("keydown", keydown, false);
					if (typeof latest.current.returnFocus === "function") latest.current.returnFocus();
					else if (previous?.isConnected && typeof previous.focus === "function") previous.focus();
				};
			}, [open]);
			if (!open) return null;
			return h("div", {
				className: "detail-drawer-backdrop",
				onClick: (event) => {
					if (event.target === event.currentTarget) requestClose();
				}
			}, h("section", {
				className: "detail-drawer",
				ref: dialogRef,
				role: "dialog",
				"aria-modal": true,
				"aria-labelledby": headingId.current,
				tabIndex: -1
			}, h("header", { className: "detail-drawer-header" }, h("h2", {
				className: "detail-drawer-title",
				id: headingId.current,
				ref: headingRef,
				tabIndex: -1
			}, title), h("button", {
				type: "button",
				className: "detail-drawer-close",
				"aria-label": label("drawerClose"),
				onClick: requestClose
			}, label("drawerClose"))), h("div", { className: "detail-drawer-body" }, children)));
		};
	}
	//#endregion
	//#region client-pipeline-editor.js
	const pipelineEditorText = {
		ru: {
			peTitle: "Сценарий этапов",
			peSubtitle: "Выберите готовый шаблон или настройте последовательность этапов (условия запуска, скрытие критериев для лида, целевые возвраты). Узловой граф (DAG) собирается и исполняется единым серверным движком.",
			pePresets: "Готовые шаблоны (в 1 клик)",
			pePreviewTeam: "Примерять роли на команду",
			pePreviewNone: "Без привязки к команде (общие роли)",
			peMappedTo: "В выбранной команде пойдёт роли",
			peAddStage: "+ Добавить этап",
			peMoveUp: "↑ Выше",
			peMoveDown: "↓ Ниже",
			peRemoveStage: "Удалить этап",
			peStageTitle: "Название этапа",
			peStageMode: "Режим этапа",
			peModeSingle: "Одна роль",
			peModeParallel: "Несколько ролей параллельно",
			peStageRole: "Роль исполнителя",
			peCustomRole: "Своё имя роли (если нет в списке)",
			peParallelRoles: "Роли для параллельного запуска",
			peStagePrompt: "Инструкция этапа",
			peReadOnly: "Только чтение (без правки файлов)",
			peCriteriaVis: "Видимость критериев приёмки",
			peVisInherit: "По настройке карточки",
			peVisAll: "Показывать ролям",
			peVisLead: "Скрыть — только тимлиду (скрыто и в сводке прошлых этапов)",
			peWhen: "Условие запуска",
			peWhenAlways: "Всегда",
			peWhenRework: "Только при доработке",
			peWhenContains: "Если прошлый этап содержит…",
			peWhenNotContains: "Если прошлый этап НЕ содержит…",
			peWhenValue: "Подстрока условия",
			peGate: "Контроль после этапа",
			peGateNone: "Без ворот — сразу дальше",
			peGateLead: "Проверка тимлидом (accept / rework)",
			peGateHuman: "Согласование человеком на доске",
			peReworkTo: "При возврате перейти к этапу",
			peReworkSame: "Этот же этап",
			peTechDetails: "Технический граф узлов (DAG) и ревизии",
			peOpenRawDag: "Открыть экспертный редактор графа (X/Y)",
			peBackToStages: "Вернуться к списку этапов",
			peDagSummary: "Скомпилированный DAG",
			peSaveAndPublish: "Сохранить и опубликовать",
			pePublishSavedHelp: "Публикует уже сохранённый черновик без новых правок — для правок используйте «Сохранить и опубликовать».",
			pePublishedBadge: "Опубликован",
			peUnpublishedBadge: "Черновик · не опубликован",
			peCustomRoleOption: "Своя роль вручную…",
			peOverwriteConfirm: "Заменить текущие несохранённые этапы выбранным шаблоном?",
			peExpandStage: "Настроить ▾",
			peCollapseStage: "Свернуть ▴",
			peAdvanced: "Условия и контроль этапа",
			peNodesEdges: "узлов / связей",
			peBadgeReadOnly: "только чтение",
			pePreviewTeamReadOnly: "команда: чтение",
			peBadgeGateLead: "гейт: лид",
			peBadgeGateHuman: "гейт: человек",
			peBadgeReworkOnly: "при доработке",
			peBadgeContains: "содержит",
			peBadgeNotContains: "не содержит",
			peTransitionImmediate: "Переход сразу после этапа",
			peNoGateBadge: "Без ворот",
			peAfterLeadGate: "После проверки тимлидом",
			peAfterHumanGate: "После согласования человеком",
			peReworkLoopTo: "↺ возврат к",
			peWriteCapable: "запись разрешена",
			peCheckCommand: "Команда проверки после этапа (необязательно)",
			peCheckTimeout: "Таймаут проверки (сек)",
			peBadgeCheck: "⚙ Проверка",
			peAfterCheckGate: "После автоматической проверки",
			peCheckPlaceholder: "Напр.: npm test, pytest -q или ./scripts/verify.sh",
			peCheckHelpShort: "Запускается на хосте после ответа роли (требуется политика команды «Доверенные процессы»).",
			peCheckHelp: "Выполняется на хосте в рабочей папке этапа (или Git worktree) после ответа роли. Требует политику команды «Доверенные процессы». Переменные: DSH_CARD_ID, DSH_STAGE_ID, DSH_WORKTREE_PATH, DSH_REPO_ROOT.",
			peCheckTrustedWarn: "⚠ Выбранная команда превью не использует политику «Доверенные процессы» — при запуске проверка будет заблокирована. Переключите политику команды во вкладке «Команды».",
			peOpenRawDagConfirm: "У этапов есть декларативные настройки (условия запуска, видимость критериев или возврат к этапу), которые будут сброшены при переходе в экспертный редактор графа. Перейти к графу (DAG)?",
			peBackToStagesLossyWarn: "Текущий граф (DAG) содержит элементы, которые нельзя без потерь представить списком этапов ({reasons}). Переход к этапам перезапишет этот граф при следующем изменении. Продолжить?",
			peLossyDagBanner: "⚠ Сценарий использует произвольный DAG ({reasons}). Любое изменение в списке этапов перезапишет пользовательский граф.",
			peLossyDagConvertConfirm: "Сценарий использует произвольный DAG ({reasons}). Заменить его скомпилированным списком этапов? Неподдерживаемые узлы и ветвления будут удалены.",
			peStageCompatReason_unsupported_node_type: "специальные узлы (artifact/subflow/team)",
			peStageCompatReason_unsupported_condition: "пользовательские условия",
			peStageCompatReason_custom_end: "нестандартные финалы",
			peStageCompatReason_unsupported_node_config: "повторы/артефакты узла",
			peStageCompatReason_parallel_divergence: "разные настройки параллельных веток",
			peStageCompatReason_branching_topology: "ветвление графа",
			peStageCompatReason_converging_topology: "схождение ветвей",
			peStageCompatReason_conditional_edges: "условные переходы",
			peStageCompatReason_no_stages: "нет узлов этапов",
			peDuplicateStage: "⧉ Дублировать",
			peUndoStageEdit: "↩ Отменить правку этапов",
			peRoutePreviewTitle: "Маршрут по этапам",
			pePreSaveWarnTitle: "⚠ Проверка совместимости с командой",
			peRemoveStageRefConfirm: "Другие этапы ссылаются на этот этап в качестве точки возврата. Удалить этап и очистить ссылки?",
			peFallbackRole: "резервная роль"
		},
		en: {
			peTitle: "Stage scenario",
			peSubtitle: "Pick a ready template or customize the ordered stage list (run conditions, lead-only criteria visibility, targeted rework jumps). The compiled DAG runs through the unified server engine.",
			pePresets: "One-click presets",
			pePreviewTeam: "Preview role mapping for team",
			pePreviewNone: "No team preview (generic roles)",
			peMappedTo: "Resolved in preview team",
			peAddStage: "+ Add stage",
			peMoveUp: "↑ Up",
			peMoveDown: "↓ Down",
			peRemoveStage: "Remove stage",
			peStageTitle: "Stage title",
			peStageMode: "Stage mode",
			peModeSingle: "Single role",
			peModeParallel: "Parallel roles",
			peStageRole: "Assigned role",
			peCustomRole: "Custom role name",
			peParallelRoles: "Roles to run in parallel",
			peStagePrompt: "Stage instructions",
			peReadOnly: "Read-only (no file edits)",
			peCriteriaVis: "Criteria visibility",
			peVisInherit: "Inherit card setting",
			peVisAll: "Visible to stage roles",
			peVisLead: "Hidden (lead only — withheld including upstream summary)",
			peWhen: "Run condition",
			peWhenAlways: "Always",
			peWhenRework: "On rework only",
			peWhenContains: "Previous output contains…",
			peWhenNotContains: "Previous output does NOT contain…",
			peWhenValue: "Match substring",
			peGate: "Stage gate",
			peGateNone: "No gate — continue automatically",
			peGateLead: "Lead check (accept / rework)",
			peGateHuman: "Human approval on board",
			peReworkTo: "On rework jump to stage",
			peReworkSame: "Current stage",
			peTechDetails: "Compiled DAG & revisions",
			peOpenRawDag: "Open expert node graph (X/Y)",
			peBackToStages: "Back to stage pipeline",
			peDagSummary: "Compiled DAG",
			peSaveAndPublish: "Save & publish",
			pePublishSavedHelp: "Publishes the already-saved draft without saving newer edits — use Save & publish instead.",
			pePublishedBadge: "Published",
			peUnpublishedBadge: "Draft · unpublished",
			peCustomRoleOption: "Custom role…",
			peOverwriteConfirm: "Replace unsaved stage edits with this preset?",
			peExpandStage: "Configure ▾",
			peCollapseStage: "Collapse ▴",
			peDuplicateStage: "⧉ Duplicate",
			peUndoStageEdit: "↩ Undo stage edit",
			peRoutePreviewTitle: "Stage route preview",
			pePreSaveWarnTitle: "⚠ Team compatibility check",
			peRemoveStageRefConfirm: "Other stages reference this stage as their rework target. Remove it and clear those references?",
			peFallbackRole: "fallback role",
			peCollapseStage: "Collapse ▴",
			peAdvanced: "Conditions & gate",
			peNodesEdges: "nodes / edges",
			peBadgeReadOnly: "read-only",
			pePreviewTeamReadOnly: "team: read tools",
			peBadgeGateLead: "gate: lead",
			peBadgeGateHuman: "gate: approval",
			peCheckCommand: "Post-stage check command (optional)",
			peCheckTimeout: "Check timeout (sec)",
			peBadgeCheck: "⚙ Check",
			peAfterCheckGate: "After host check",
			peCheckPlaceholder: "e.g. npm test, pytest -q, or ./scripts/verify.sh",
			peCheckHelpShort: "Runs on Host after the role finishes (requires team policy \"Trusted processes\").",
			peCheckHelp: "Runs on Host in the stage working folder (or Git worktree) after the role finishes. Requires team policy \"Trusted processes\". Env: DSH_CARD_ID, DSH_STAGE_ID, DSH_WORKTREE_PATH, DSH_REPO_ROOT.",
			peCheckTrustedWarn: "⚠ Selected preview team does not use \"Trusted processes\" policy — runs with checkCommand will be blocked. Switch the team policy in the Teams tab.",
			peBadgeReworkOnly: "on rework",
			peBadgeContains: "contains",
			peBadgeNotContains: "not contains",
			peTransitionImmediate: "Immediate transition",
			peNoGateBadge: "No gate",
			peAfterLeadGate: "After lead gate",
			peAfterHumanGate: "After human approval",
			peReworkLoopTo: "↺ rework to",
			peWriteCapable: "write enabled",
			peOpenRawDagConfirm: "Stages use declarative options (run conditions, criteria visibility, or rework target) that will be dropped when editing the raw DAG graph. Open expert node graph?",
			peBackToStagesLossyWarn: "The current DAG contains structures that cannot be losslessly represented as a linear stage list ({reasons}). Switching to stages will overwrite the DAG on the next edit. Continue?",
			peLossyDagBanner: "⚠ This scenario uses a custom DAG ({reasons}). Any edit in the stage list will overwrite the custom graph.",
			peLossyDagConvertConfirm: "This scenario uses a custom DAG ({reasons}). Replace it with the compiled stage list? Unsupported nodes and branches will be removed.",
			peStageCompatReason_unsupported_node_type: "special nodes (artifact/subflow/team)",
			peStageCompatReason_unsupported_condition: "custom condition nodes",
			peStageCompatReason_custom_end: "custom end nodes",
			peStageCompatReason_unsupported_node_config: "node retries/required artifacts",
			peStageCompatReason_parallel_divergence: "divergent parallel branches",
			peStageCompatReason_branching_topology: "graph branching",
			peStageCompatReason_converging_topology: "converging edges",
			peStageCompatReason_conditional_edges: "conditional edges",
			peStageCompatReason_no_stages: "no stage nodes"
		}
	};
	const GENERIC_ROLES = [
		"executor",
		"analyst",
		"developer",
		"reviewer",
		"architect",
		"lead"
	];
	function createPipelineEditor({ React, h, t, helpers, call }) {
		const { field, area, choose, button } = helpers;
		return function PipelineEditor({ data, record, setRecord, dirty, setDirty, busy, work, reload, onError, renderRawDag, renderLifecycle }) {
			const [rawMode, setRawMode] = React.useState(false);
			const [previewKey, setPreviewKey] = React.useState("");
			const [expandedStageId, setExpandedStageId] = React.useState(null);
			const [customRoleStages, setCustomRoleStages] = React.useState({});
			const [timeoutDrafts, setTimeoutDrafts] = React.useState({});
			const [checkCmdDrafts, setCheckCmdDrafts] = React.useState({});
			const [undoStack, setUndoStack] = React.useState([]);
			const isRu = t("lead") === "Координатор";
			const confirmWindowOrDialog = async (message, title = t("peTitle")) => {
				if (typeof globalThis.window?.confirm === "function") return Boolean(globalThis.window.confirm(message));
				if (typeof helpers?.confirmAction === "function") return Boolean(await helpers.confirmAction({
					title,
					message
				}));
				return false;
			};
			const confirmDialogFirst = async (message, title = t("peTitle")) => {
				if (typeof helpers?.confirmAction === "function") return Boolean(await helpers.confirmAction({
					title,
					message
				}));
				if (typeof globalThis.window?.confirm === "function") return Boolean(globalThis.window.confirm(message));
				return false;
			};
			const workflow = record?.workflow ?? compileStagesToWorkflow({ name: isRu ? "Новый конвейер" : "New scenario" }, BUILTIN_PIPELINES[0].stages);
			const compat = inspectWorkflowStageCompatibility(workflow);
			const formatCompatReasons = (reasons = []) => reasons.map((code) => {
				const key = `peStageCompatReason_${String(code ?? "").split(":")[0]}`;
				const translated = t(key);
				return translated && translated !== key ? translated : String(code);
			}).join(", ");
			const stages = extractStagesFromWorkflow(workflow);
			const latestPub = (data?.workflowRevisions ?? []).filter((rev) => rev.draftId === record?.id).sort((a, b) => Number(b.revision ?? 0) - Number(a.revision ?? 0))[0] ?? null;
			const isPublishedCurrent = Boolean(latestPub && !dirty && Number(latestPub.revision) === Number(record?.revision));
			const displayName = localizedPipelineName({
				id: record?.id,
				workflow
			}, isRu);
			const displayDesc = localizedPipelineDescription({
				id: record?.id,
				workflow
			}, isRu);
			const teamChoices = [...(data?.teamRevisions ?? []).map((rev) => ({
				key: `rev:${rev.id}`,
				label: `${rev.team?.name ?? rev.id} (rev ${rev.revision})`,
				team: rev.team
			})), ...(data?.teams ?? data?.teamDrafts ?? []).map((draft) => ({
				key: `draft:${draft.id}`,
				label: `${draft.team?.name ?? draft.id} (${t("draftRevision")}${draft.revision})`,
				team: draft.team
			}))];
			const selectedPreview = teamChoices.find((item) => item.key === previewKey) ?? teamChoices[0] ?? null;
			const previewTeam = selectedPreview?.team ?? null;
			const teamRoleNames = previewTeam ? [...(previewTeam.roles ?? []).map((r) => r.name), ...previewTeam.coordinator?.name ? [previewTeam.coordinator.name] : []].filter(Boolean) : [];
			const roleSuggestions = [.../* @__PURE__ */ new Set([...teamRoleNames, ...GENERIC_ROLES])];
			const commitStages = (nextName, nextDesc, nextStages) => {
				if (compat.mode === "dag" && compat.lossy && typeof globalThis.window?.confirm === "function") {
					if (!globalThis.window.confirm(t("peLossyDagConvertConfirm").replace("{reasons}", formatCompatReasons(compat.reasons)))) return false;
				}
				setUndoStack((prev) => [...prev.slice(-14), workflow]);
				const compiled = compileStagesToWorkflow({
					name: nextName,
					description: nextDesc
				}, nextStages);
				if (typeof nextName === "string" && !nextName.trim()) compiled.name = "";
				setRecord({
					...record,
					workflow: compiled
				});
				setDirty(true);
				return true;
			};
			const undoLastStageEdit = () => {
				if (undoStack.length === 0) return;
				const prev = undoStack[undoStack.length - 1];
				setUndoStack((s) => s.slice(0, -1));
				setRecord({
					...record,
					workflow: prev
				});
				setDirty(true);
			};
			const updateStage = (idx, patch) => {
				const next = stages.map((st, i) => {
					if (i !== idx) return st;
					const merged = {
						...st,
						...patch
					};
					if (patch.role !== void 0 && !Array.isArray(patch.roles)) merged.roles = merged.mode === "parallel" ? [...new Set([patch.role, ...st.roles ?? []].filter(Boolean))] : [patch.role];
					if (patch.mode === "parallel" && (!merged.roles || merged.roles.length < 2)) {
						const second = roleSuggestions.find((r) => r !== merged.role) ?? merged.role;
						merged.roles = [...new Set([merged.role, second].filter(Boolean))];
					}
					return merged;
				});
				return commitStages(workflow.name, workflow.description ?? "", next);
			};
			const moveStage = (idx, delta) => {
				const target = idx + delta;
				if (target < 0 || target >= stages.length) return;
				const copy = [...stages];
				const [item] = copy.splice(idx, 1);
				copy.splice(target, 0, item);
				commitStages(workflow.name, workflow.description ?? "", copy);
			};
			const removeStage = async (idx) => {
				if (stages.length <= 1) return;
				const target = stages[idx];
				if (target?.id && stages.some((s, i) => i !== idx && s.reworkToStageId === target.id)) {
					if (!await confirmDialogFirst(t("peRemoveStageRefConfirm"), t("peRemoveStage"))) return;
				}
				const next = stages.filter((_, i) => i !== idx).map((s) => target?.id && s.reworkToStageId === target.id ? {
					...s,
					reworkToStageId: ""
				} : s);
				commitStages(workflow.name, workflow.description ?? "", next);
			};
			const duplicateStage = (idx) => {
				const source = stages[idx];
				if (!source) return;
				const existingIds = new Set(stages.map((s) => s.id));
				let n = 2;
				let newId = `${source.id}-copy`;
				while (existingIds.has(newId)) newId = `${source.id}-copy-${n++}`;
				const suffix = isRu ? " (копия)" : " (copy)";
				const copyTitle = `${localizedStageTitle(source, isRu)}${suffix}`.slice(0, 120);
				const cloneStage = {
					...source,
					id: newId,
					title: copyTitle
				};
				const next = [...stages];
				next.splice(idx + 1, 0, cloneStage);
				commitStages(workflow.name, workflow.description ?? "", next);
				setExpandedStageId(newId);
			};
			const addStage = () => {
				const defaultRole = teamRoleNames[0] ?? "executor";
				const existingIds = new Set(stages.map((s) => s.id));
				let nextIndex = stages.length + 1;
				while (existingIds.has(`stage-${nextIndex}`)) nextIndex += 1;
				const newId = `stage-${nextIndex}`;
				const next = [...stages, {
					id: newId,
					title: isRu ? `Этап ${nextIndex}` : `Stage ${nextIndex}`,
					mode: "single",
					role: defaultRole,
					roles: [defaultRole],
					readOnly: false,
					criteriaVisibility: "inherit",
					prompt: isRu ? "Выполни свою часть задачи и зафиксируй результат." : "Complete your assigned stage and record a clear summary of results.",
					when: { type: "always" },
					gate: "none",
					reworkToStageId: ""
				}];
				commitStages(workflow.name, workflow.description ?? "", next);
				setExpandedStageId(newId);
			};
			const flushPendingWorkflow = () => {
				const hasPendingCmd = Object.keys(checkCmdDrafts).length > 0;
				const hasPendingTimeout = Object.keys(timeoutDrafts).length > 0;
				if (!hasPendingCmd && !hasPendingTimeout) return workflow;
				const mergedStages = stages.map((st) => {
					const next = { ...st };
					if (Object.hasOwn(checkCmdDrafts, st.id)) next.checkCommand = String(checkCmdDrafts[st.id] ?? "").trim();
					if (Object.hasOwn(timeoutDrafts, st.id)) {
						const num = Number.parseInt(String(timeoutDrafts[st.id] ?? ""), 10);
						next.checkTimeoutSeconds = Number.isFinite(num) && num > 0 ? Math.max(5, Math.min(3600, num)) : 300;
					}
					return next;
				});
				const compiled = compileStagesToWorkflow({
					name: workflow.name,
					description: workflow.description ?? ""
				}, mergedStages);
				setCheckCmdDrafts({});
				setTimeoutDrafts({});
				setRecord({
					...record,
					workflow: compiled
				});
				return compiled;
			};
			const saveDraft = () => work(async () => {
				const flushed = flushPendingWorkflow();
				setRecord(await call("save_workflow", {
					...record.id ? { id: record.id } : {},
					expectedRevision: record.revision ?? 0,
					workflow: flushed
				}));
				setDirty(false);
				await reload();
			});
			const publishFlow = () => work(async () => {
				await call("publish_workflow", {
					id: record.id,
					expectedRevision: record.revision
				});
				await reload();
			});
			const saveAndPublishFlow = () => work(async () => {
				const flushed = flushPendingWorkflow();
				let current = record;
				if (dirty || !current?.id || flushed !== workflow) {
					current = await call("save_workflow", {
						...current?.id ? { id: current.id } : {},
						expectedRevision: current?.revision ?? 0,
						workflow: flushed
					});
					setRecord(current);
					setDirty(false);
				}
				await call("publish_workflow", {
					id: current.id,
					expectedRevision: current.revision
				});
				await reload();
			});
			const openRawDag = async () => {
				const flushed = flushPendingWorkflow();
				if (Array.isArray(flushed?.stages) && flushed.stages.some((s) => s?.when?.type && s.when.type !== "always" || s?.criteriaVisibility && s.criteriaVisibility !== "inherit" || Boolean(s?.reworkToStageId))) {
					if (!await confirmWindowOrDialog(t("peOpenRawDagConfirm"), t("peOpenRawDag"))) return;
				}
				setRawMode(true);
			};
			const backToStages = async () => {
				if (compat.mode === "dag" && compat.lossy) {
					if (!await confirmWindowOrDialog(t("peBackToStagesLossyWarn").replace("{reasons}", formatCompatReasons(compat.reasons)), t("peBackToStages"))) return;
				}
				setRawMode(false);
			};
			if (rawMode && typeof renderRawDag === "function") return h("div", { className: "stack" }, h("div", { className: "row between" }, h("strong", null, t("peTitle")), button(t("peBackToStages"), backToStages, {
				"data-open-raw-dag": "true",
				"data-toggle-dag-editor": "true"
			})), renderRawDag());
			return h("div", { className: "stack" }, h("div", { className: "card stack" }, h("div", { className: "row between" }, h("div", null, h("div", {
				className: "row",
				style: {
					gap: "8px",
					alignItems: "center"
				}
			}, h("h3", { style: { margin: 0 } }, t("peTitle")), h("span", { className: `badge${isPublishedCurrent ? " badge-ok" : ""}` }, isPublishedCurrent ? `${t("pePublishedBadge")} · v${latestPub.revision}` : t("peUnpublishedBadge"))), h("p", {
				className: "small muted",
				style: { margin: "4px 0 0" }
			}, t("peSubtitle"))), h("div", { className: "row" }, button(t("save"), saveDraft, { disabled: busy }), button(t("peSaveAndPublish"), saveAndPublishFlow, {
				disabled: Boolean(busy || isPublishedCurrent),
				className: "primary"
			}), button(t("publish"), publishFlow, {
				disabled: busy || dirty || !record.id,
				title: t("pePublishSavedHelp")
			}))), h("div", {
				className: "row",
				style: {
					alignItems: "flex-end",
					flexWrap: "wrap"
				}
			}, h("div", { style: {
				flex: "2 1 260px",
				minWidth: "240px"
			} }, field(t("name"), displayName, (value) => commitStages(value, workflow.description ?? "", stages))), h("div", { style: {
				flex: "1 1 200px",
				minWidth: "180px"
			} }, choose(t("pePreviewTeam"), selectedPreview?.key ?? "", teamChoices.map((c) => ({
				value: c.key,
				label: c.label
			})), setPreviewKey, t("pePreviewNone")))), area(t("description") ?? "Описание", displayDesc, (value) => commitStages(workflow.name, value, stages), {
				rows: 1,
				className: "tsn-compact-ta"
			}), h("div", { className: "stack" }, h("span", { className: "small muted" }, t("pePresets")), h("div", { className: "tsn-preset-grid" }, ...BUILTIN_PIPELINES.map((preset) => {
				const isPresetActive = preset.stages.length === stages.length && preset.stages.every((ps, i) => ps.id === stages[i]?.id && ps.gate === stages[i]?.gate);
				const presetLabel = localizedPipelineName(preset, isRu);
				const presetDesc = localizedPipelineDescription(preset, isRu);
				return h("button", {
					type: "button",
					key: preset.id,
					className: `tsn-preset-card${isPresetActive ? " active" : ""}`,
					title: presetDesc,
					onClick: async () => {
						if (dirty && !await confirmWindowOrDialog(t("peOverwriteConfirm"), t("pePresets"))) return;
						setCheckCmdDrafts({});
						setTimeoutDrafts({});
						const nextStages = preset.stages.map((s) => ({
							...s,
							title: localizedStageTitle(s, isRu),
							prompt: localizedStagePrompt(s, isRu)
						}));
						commitStages(displayName?.trim() ? displayName : presetLabel, presetDesc, nextStages);
						setExpandedStageId(null);
					}
				}, h("strong", null, presetLabel), h("span", { className: "small muted" }, preset.stages.map((s) => localizedStageTitle(s, isRu)).join(" → ")));
			}))), (() => {
				const compatWarnings = [];
				const routeItems = stages.map((st, sIdx) => {
					const stTitle = localizedStageTitle(st, isRu);
					const mapped = (st.mode === "parallel" ? st.roles ?? [] : [st.role]).map((r) => {
						if (!previewTeam) return {
							raw: r,
							resolved: r,
							fallback: false
						};
						const res = resolveRoleForStage(r, previewTeam);
						const exact = teamRoleNames.includes(r);
						if (!res) compatWarnings.push(`${stTitle}: ${isRu ? "не найдена роль" : "missing role"} "${r}"`);
						return {
							raw: r,
							resolved: res || "?",
							fallback: Boolean(res && !exact)
						};
					});
					const stCmd = Object.hasOwn(checkCmdDrafts, st.id) ? checkCmdDrafts[st.id] : st.checkCommand;
					if (String(stCmd ?? "").trim() && previewTeam && previewTeam.policy?.mode !== "trusted-exec") compatWarnings.push(`${stTitle}: ${isRu ? "команда проверки требует trusted-exec" : "checkCommand requires trusted-exec"}`);
					return {
						id: st.id,
						idx: sIdx + 1,
						title: stTitle,
						mapped,
						gate: st.gate
					};
				});
				return h("div", {
					className: "tsn-route-preview stack",
					"data-route-preview": "true",
					style: {
						gap: "4px",
						padding: "8px 10px",
						borderRadius: "8px",
						border: "1px solid var(--dsw-alias-border-l1)"
					}
				}, h("span", {
					className: "small muted",
					style: { fontWeight: 600 }
				}, t("peRoutePreviewTitle")), h("div", {
					className: "row",
					style: {
						gap: "6px",
						flexWrap: "wrap",
						alignItems: "center"
					}
				}, ...routeItems.map((ri, i) => h(React.Fragment, { key: ri.id }, i > 0 && h("span", { className: "small muted" }, "→"), h("span", { className: "badge" }, `#${ri.idx} ${ri.title} (${ri.mapped.map((m) => m.fallback ? `${m.raw} → ${m.resolved} [${t("peFallbackRole")}]` : m.resolved).join(", ")})`)))), compatWarnings.length > 0 && h("div", {
					className: "tsn-triage-card warn small",
					"data-pipeline-compat-warn": "true",
					style: {
						marginTop: "4px",
						padding: "6px 8px"
					}
				}, h("strong", null, t("pePreSaveWarnTitle")), h("div", null, compatWarnings.join("; "))));
			})()), compat.mode === "dag" && compat.lossy && h("div", {
				className: "tsn-triage-card warn row between",
				"data-pipeline-dag-lossy": "true",
				"data-flow-stages-warn": "true"
			}, h("span", { className: "small" }, t("peLossyDagBanner").replace("{reasons}", formatCompatReasons(compat.reasons))), typeof renderRawDag === "function" && button(t("peOpenRawDag"), openRawDag, {
				className: "tsn-pill-btn",
				"data-open-raw-dag": "true",
				"data-toggle-dag-editor": "true"
			})), ...stages.map((stage, idx) => {
				const stageTitle = localizedStageTitle(stage, isRu);
				const stagePrompt = localizedStagePrompt(stage, isRu);
				const mappedPreviewRole = previewTeam ? resolveRoleForStage(stage.role, previewTeam) : "";
				const previewRoleObj = previewTeam ? (previewTeam.roles ?? []).find((r) => r.name === mappedPreviewRole) ?? (previewTeam.coordinator?.name === mappedPreviewRole ? previewTeam.coordinator : null) : null;
				const writeTools = (previewRoleObj?.tools ?? []).filter((x) => [
					"write",
					"edit",
					"pwsh",
					"bash"
				].includes(x));
				const capabilityBadge = stage.readOnly ? h("span", { className: "badge" }, t("peBadgeReadOnly")) : previewRoleObj?.tools?.length ? writeTools.length > 0 ? h("span", { className: "badge badge-ok" }, writeTools.join(" / ")) : h("span", { className: "badge" }, t("pePreviewTeamReadOnly")) : h("span", { className: "badge badge-ok" }, t("peWriteCapable"));
				const whenType = stage.when?.type ?? "always";
				const isExpanded = (expandedStageId ?? stages[0]?.id ?? "") === stage.id;
				const isCustomRole = Boolean(customRoleStages[stage.id]) || Boolean(stage.role) && !roleSuggestions.includes(stage.role);
				const isFallbackRole = Boolean(previewTeam && mappedPreviewRole && !teamRoleNames.includes(stage.role));
				const roleSummary = stage.mode === "parallel" ? (stage.roles ?? []).join(" + ") : `${stage.role}${mappedPreviewRole && mappedPreviewRole !== stage.role ? ` → ${mappedPreviewRole}` : ""}${isFallbackRole ? ` (${t("peFallbackRole")})` : ""}`;
				const prevStage = idx > 0 ? stages[idx - 1] : null;
				const prevTargetIdx = prevStage ? prevStage.reworkToStageId ? stages.findIndex((s) => s.id === prevStage.reworkToStageId) : idx - 1 : -1;
				const resolvedTargetIdx = prevTargetIdx >= 0 ? prevTargetIdx : idx - 1;
				const targetStage = resolvedTargetIdx >= 0 ? stages[resolvedTargetIdx] : null;
				const toggleParallelRole = (roleName) => {
					const list = Array.isArray(stage.roles) ? stage.roles : [stage.role];
					const next = list.includes(roleName) ? list.filter((r) => r !== roleName) : [...list, roleName];
					if (next.length === 0) return;
					updateStage(idx, {
						roles: next,
						role: next[0]
					});
				};
				const stageCheckRaw = Object.hasOwn(checkCmdDrafts, stage.id) ? checkCmdDrafts[stage.id] : stage.checkCommand ?? "";
				const hasStageCheck = Boolean(String(stageCheckRaw).trim());
				const selfReworkTargetIdx = stage.reworkToStageId ? stages.findIndex((s) => s.id === stage.reworkToStageId) : -1;
				const selfReworkTarget = (stage.gate !== "none" || hasStageCheck) && selfReworkTargetIdx >= 0 ? stages[selfReworkTargetIdx] : null;
				const prevStageCheckRaw = prevStage ? Object.hasOwn(checkCmdDrafts, prevStage.id) ? checkCmdDrafts[prevStage.id] : prevStage.checkCommand ?? "" : "";
				const prevHasCheck = Boolean(String(prevStageCheckRaw).trim());
				return h(React.Fragment, { key: `${stage.id}-${idx}` }, idx > 0 && h("div", { className: "tsn-stage-connector" }, prevStage?.gate === "none" && !prevHasCheck ? h(React.Fragment, null, h("span", null, `↓ ${t("peTransitionImmediate")} ${idx}`), h("span", { className: "badge" }, t("peNoGateBadge"))) : prevStage?.gate === "none" && prevHasCheck ? h(React.Fragment, null, h("span", null, `↓ ${t("peAfterCheckGate")}`), h("span", { className: "badge badge-info" }, `${t("peBadgeCheck")} (${t("peReworkLoopTo")} #${resolvedTargetIdx + 1} ${targetStage ? localizedStageTitle(targetStage, isRu) : ""})`)) : h(React.Fragment, null, h("span", null, `↓ ${prevStage?.gate === "lead" ? t("peAfterLeadGate") : t("peAfterHumanGate")}`), h("span", { className: "badge badge-warn" }, `${prevStage?.gate === "lead" ? t("peBadgeGateLead") : t("peBadgeGateHuman")}${prevHasCheck ? ` + ${t("peBadgeCheck")}` : ""} (${t("peReworkLoopTo")} #${resolvedTargetIdx + 1} ${targetStage ? localizedStageTitle(targetStage, isRu) : ""})`))), h("section", {
					className: `card stack tsn-stage-card${isExpanded ? " expanded" : ""}`,
					"data-pipeline-stage": stage.id
				}, h("div", { className: "tsn-stage-head row between" }, h("div", {
					className: "row",
					style: { alignItems: "center" }
				}, h("span", { className: "tsn-stage-num" }, String(idx + 1)), h("strong", null, stageTitle), roleSummary && h("span", { className: "badge badge-info" }, roleSummary), capabilityBadge, hasStageCheck && h("span", {
					className: "badge badge-info",
					title: String(stageCheckRaw).trim()
				}, t("peBadgeCheck")), stage.gate === "lead" && h("span", { className: "badge badge-warn" }, t("peBadgeGateLead")), stage.gate === "human" && h("span", { className: "badge badge-warn" }, t("peBadgeGateHuman")), whenType === "on_rework" && h("span", { className: "badge" }, t("peBadgeReworkOnly")), whenType === "contains" && h("span", {
					className: "badge",
					"data-stage-badge-when": "contains",
					title: String(stage.when?.value ?? "")
				}, stage.when?.value ? `${t("peBadgeContains")}: ${String(stage.when.value).slice(0, 24)}` : t("peBadgeContains")), whenType === "not_contains" && h("span", {
					className: "badge",
					"data-stage-badge-when": "not_contains",
					title: String(stage.when?.value ?? "")
				}, stage.when?.value ? `${t("peBadgeNotContains")}: ${String(stage.when.value).slice(0, 24)}` : t("peBadgeNotContains")), selfReworkTarget && h("span", {
					className: "badge",
					"data-stage-badge-rework-to": selfReworkTarget.id
				}, `${t("peReworkLoopTo")} #${selfReworkTargetIdx + 1} ${localizedStageTitle(selfReworkTarget, isRu)}`)), h("div", { className: "row" }, button(t("peMoveUp"), () => moveStage(idx, -1), {
					disabled: idx === 0,
					"aria-label": `${t("peMoveUp")}: ${stageTitle}`
				}), button(t("peMoveDown"), () => moveStage(idx, 1), {
					disabled: idx === stages.length - 1,
					"aria-label": `${t("peMoveDown")}: ${stageTitle}`
				}), button(t("peDuplicateStage"), () => duplicateStage(idx), {
					"data-duplicate-stage": stage.id,
					"aria-label": `${t("peDuplicateStage")}: ${stageTitle}`
				}), button(t("peRemoveStage"), () => void removeStage(idx), {
					disabled: stages.length <= 1,
					"data-remove-stage": stage.id,
					"aria-label": `${t("peRemoveStage")}: ${stageTitle}`
				}), button(isExpanded ? t("peCollapseStage") : t("peExpandStage"), () => setExpandedStageId(isExpanded ? "__none__" : stage.id)))), !isExpanded && stagePrompt && h("p", {
					className: "small muted",
					style: { margin: 0 }
				}, stagePrompt.length > 140 ? `${stagePrompt.slice(0, 140)}…` : stagePrompt), isExpanded && h(React.Fragment, null, h("div", { className: "row" }, field(t("peStageTitle"), stageTitle, (value) => updateStage(idx, { title: value })), choose(t("peStageMode"), stage.mode, [{
					value: "single",
					label: t("peModeSingle")
				}, {
					value: "parallel",
					label: t("peModeParallel")
				}], (value) => {
					if (value) updateStage(idx, { mode: value });
				})), stage.mode === "single" ? h("div", { className: "row" }, choose(t("peStageRole"), isCustomRole ? "__custom__" : stage.role, [...roleSuggestions.map((r) => ({
					value: r,
					label: r
				})), {
					value: "__custom__",
					label: t("peCustomRoleOption")
				}], (value) => {
					if (value === "__custom__") {
						setCustomRoleStages((prev) => ({
							...prev,
							[stage.id]: true
						}));
						return;
					}
					if (value) {
						setCustomRoleStages((prev) => ({
							...prev,
							[stage.id]: false
						}));
						updateStage(idx, {
							role: value,
							roles: [value]
						});
					}
				}), isCustomRole && field(t("peCustomRole"), stage.role, (value) => updateStage(idx, {
					role: value,
					roles: [value]
				})), mappedPreviewRole && h("span", {
					className: "small muted",
					style: {
						alignSelf: "flex-end",
						paddingBottom: "6px"
					}
				}, `${t("peMappedTo")}: ${mappedPreviewRole}`)) : h("div", { className: "stack" }, h("span", { className: "small muted" }, t("peParallelRoles")), h("div", { className: "row" }, ...roleSuggestions.map((roleName) => {
					const active = (stage.roles ?? []).includes(roleName);
					return button(active ? `✓ ${roleName}` : roleName, () => toggleParallelRole(roleName), {
						key: roleName,
						className: active ? "selected" : ""
					});
				}))), area(t("peStagePrompt"), stagePrompt, (value) => updateStage(idx, { prompt: value }), { rows: 2 }), h("label", { className: "check" }, h("input", {
					type: "checkbox",
					checked: Boolean(stage.readOnly),
					onChange: (e) => updateStage(idx, { readOnly: Boolean(e.target.checked) })
				}), t("peReadOnly")), h("div", { className: "tsn-grid-3" }, choose(t("peGate"), stage.gate ?? "none", [
					{
						value: "none",
						label: t("peGateNone")
					},
					{
						value: "lead",
						label: t("peGateLead")
					},
					{
						value: "human",
						label: t("peGateHuman")
					}
				], (value) => {
					if (value) updateStage(idx, { gate: value });
				}), choose(t("peWhen"), whenType, [
					{
						value: "always",
						label: t("peWhenAlways")
					},
					{
						value: "on_rework",
						label: t("peWhenRework")
					},
					{
						value: "contains",
						label: t("peWhenContains")
					},
					{
						value: "not_contains",
						label: t("peWhenNotContains")
					}
				], (value) => {
					if (value) updateStage(idx, { when: {
						type: value,
						value: stage.when?.value ?? ""
					} });
				}), choose(t("peCriteriaVis"), stage.criteriaVisibility ?? "inherit", [
					{
						value: "inherit",
						label: t("peVisInherit")
					},
					{
						value: "all",
						label: t("peVisAll")
					},
					{
						value: "lead_only",
						label: t("peVisLead")
					}
				], (value) => {
					if (value) updateStage(idx, { criteriaVisibility: value });
				})), h("div", {
					className: "row",
					style: { alignItems: "flex-end" }
				}, h("div", { style: { flex: "2 1 260px" } }, field(t("peCheckCommand"), stageCheckRaw, (value) => {
					setCheckCmdDrafts((prev) => ({
						...prev,
						[stage.id]: value
					}));
					setDirty(true);
				}, {
					placeholder: t("peCheckPlaceholder"),
					spellCheck: false,
					autoComplete: "off",
					"data-stage-check-command": stage.id,
					style: { fontFamily: "ui-monospace, Consolas, monospace" },
					onBlur: () => {
						if (!Object.hasOwn(checkCmdDrafts, stage.id)) return;
						const trimmed = String(checkCmdDrafts[stage.id] ?? "").trim();
						if (trimmed !== String(stage.checkCommand ?? "").trim()) {
							if (updateStage(idx, { checkCommand: trimmed }) === false) return;
						}
						setCheckCmdDrafts((prev) => {
							const next = { ...prev };
							delete next[stage.id];
							return next;
						});
					}
				})), hasStageCheck && h("div", { style: { flex: "0 0 150px" } }, field(t("peCheckTimeout"), timeoutDrafts[stage.id] ?? String(stage.checkTimeoutSeconds ?? 300), (value) => {
					const cleaned = String(value ?? "").replace(/[^\d]/g, "");
					setTimeoutDrafts((prev) => ({
						...prev,
						[stage.id]: cleaned
					}));
					setDirty(true);
				}, {
					type: "text",
					inputMode: "numeric",
					placeholder: "5–3600",
					"data-stage-check-timeout": stage.id,
					onBlur: () => {
						const raw = timeoutDrafts[stage.id];
						if (raw === void 0) return;
						const num = Number.parseInt(raw, 10);
						const clamped = Number.isFinite(num) && num > 0 ? Math.max(5, Math.min(3600, num)) : 300;
						setTimeoutDrafts((prev) => {
							const next = { ...prev };
							delete next[stage.id];
							return next;
						});
						updateStage(idx, { checkTimeoutSeconds: clamped });
					}
				}))), h("p", {
					className: "small muted",
					style: { margin: "2px 0 4px" }
				}, hasStageCheck ? t("peCheckHelp") : t("peCheckHelpShort")), hasStageCheck && previewTeam && previewTeam.policy?.mode !== "trusted-exec" && h("div", {
					className: "tsn-triage-card warn small",
					"data-check-policy-warn": stage.id
				}, t("peCheckTrustedWarn")), (whenType === "contains" || whenType === "not_contains" || stage.gate !== "none" || hasStageCheck) && h("div", { className: "row" }, (whenType === "contains" || whenType === "not_contains") && field(t("peWhenValue"), stage.when?.value ?? "", (value) => updateStage(idx, { when: {
					type: whenType,
					value
				} })), (stage.gate !== "none" || hasStageCheck) && choose(t("peReworkTo"), stage.reworkToStageId || "", stages.slice(0, idx + 1).map((s, sIdx) => ({
					value: s.id,
					label: `#${sIdx + 1} ${localizedStageTitle(s, isRu)}`
				})), (value) => updateStage(idx, { reworkToStageId: value }), `${t("peReworkSame")} (${stageTitle})`)))));
			}), h("div", { className: "row" }, button(t("peAddStage"), addStage), undoStack.length > 0 && button(t("peUndoStageEdit"), undoLastStageEdit, {
				"data-undo-stage-edit": "true",
				className: "tsn-pill-btn"
			})), h("details", { className: "card stack" }, h("summary", null, `${t("peTechDetails")} (${workflow.nodes?.length ?? 0} / ${workflow.edges?.length ?? 0} ${t("peNodesEdges")})`), typeof renderRawDag === "function" && h("div", { className: "row" }, button(t("peOpenRawDag"), openRawDag, {
				"data-open-raw-dag": "true",
				"data-toggle-dag-editor": "true"
			})), typeof renderLifecycle === "function" && renderLifecycle()));
		};
	}
	//#endregion
	//#region client-board-seats.js
	const boardSeatsText = {
		ru: {
			bsSectionTitle: "Команда и конвейер агентов",
			bsOpenStudio: "Конструктор команд ↗",
			bsTeam: "Команда",
			bsSelectTeam: "Выберите опубликованную команду",
			bsNoTeams: "Нет опубликованных команд — создайте и опубликуйте в Team Studio",
			bsPipeline: "Сценарий (этапы)",
			bsAttachTeam: "Подключить команду",
			bsSaveSettings: "Сохранить настройки",
			bsSaved: "Настройки карточки сохранены",
			bsStartPipeline: "▶ Запустить сценарий",
			bsStopPipeline: "⏹ Остановить",
			bsOpenSession: "Открыть сессию роли ↗",
			bsRoleMapping: "Роли по этапам сценария",
			bsDefaultRole: "По умолчанию",
			bsCriteria: "Критерии приёмки",
			bsCriteriaVis: "Видимость критериев",
			bsVisLeadOnly: "Только тимлид (защита от подгонки)",
			bsVisAll: "Все роли этапов",
			bsPolicy: "Финал после команды",
			bsPolicyReview: "На приёмку человеку → Done",
			bsPolicyAuto: "Автоприёмка тимлидом → Done",
			bsMaxRework: "Макс. кругов доработки",
			bsAutoStart: "Автостарт при переводе в To Do",
			bsMemory: "Память проекта (.dsh/PROJECT_MEMORY.md)",
			bsDependsOn: "Зависимости (стартовать после Done у карточек)",
			bsNoOtherCards: "Других карточек на доске пока нет",
			bsConfigToggle: "Настройки команды, ролей и зависимостей",
			bsWaitingAnswer: "Роль ждёт ответа пользователя",
			bsAnswerPlaceholder: "Введите ответ для активной роли…",
			bsSendAnswer: "Отправить ответ",
			bsStageApprovalTitle: "Требуется согласование этапа человеком",
			bsApproveStageNote: "Комментарий к следующему этапу (необязательно)",
			bsApproveStage: "✓ Одобрить этап и продолжить",
			bsWaitingReviewTitle: "Результат готов — требуется приёмка",
			bsAcceptDone: "✓ Принять → Done",
			bsReworkBtn: "↩ На доработку",
			bsReworkReason: "Что доработать (комментарий команде)",
			bsReworkStage: "Начать доработку с этапа",
			bsArtifacts: "Артефакты этапов",
			bsReadFull: "Прочитать отчёт",
			bsHideFull: "Скрыть",
			bsRetryRead: "Повторить чтение",
			bsArtifactNotPersisted: "Не сохранён на диск",
			bsConsults: "Взаимодействие ролей (consult_teammate)",
			bsBlockedBy: "Ожидает завершения зависимостей",
			bsReworkBadge: "Доработка",
			bsReviewBadge: "На приёмке",
			bsTokens: "токенов",
			bsModeAnalysis: "только анализ",
			bsModeEdit: "правка файлов",
			bsModeTrusted: "процессы и тесты",
			bsBadgeReadOnly: "только чтение",
			bsBadgeGateLead: "контроль лида",
			bsBadgeGateHuman: "согласование",
			bsResultTitle: "Итог команды",
			bsUnsavedHint: "Настройки изменены",
			bsResetChanges: "Сбросить",
			bsVerdictTitle: "Вердикт тимлида",
			bsVerdictAccept: "Принято",
			bsVerdictRework: "На доработку",
			bsAutoReworkStage: "Начать доработку с этапа: автоматически",
			bsCardStatus_backlog: "Входящие",
			bsCardStatus_todo: "К запуску",
			bsCardStatus_running: "В работе",
			bsCardStatus_in_progress: "В работе",
			bsCardStatus_done: "✓ Готово",
			bsCardStatus_failed: "Ошибка",
			bsCardStatus_blocked: "Заблокировано",
			bsFinalStepReview: "Приёмка",
			bsFinalStepHuman: "Человек на доске",
			bsRoundCounter: "Раунд доработок",
			bsAnswerReady: "Ответ получен",
			bsTriageEvaluate: "✨ 1. Оценить задачу диспетчером",
			bsTriageEvaluating: "⏳ Диспетчер анализирует задачу…",
			bsTriageReevaluate: "↻ Переоценить",
			bsTriageConfirmAttach: "✓ 2. Подтвердить и подключить команду",
			bsTriageConfirmStart: "✓ 2. Подтвердить и запустить конвейер",
			bsTriageCreateDraft: "✨ Создать черновик в Team Studio →",
			bsTriageCreatingDraft: "Создаём черновик…",
			bsTriageVerifiedPill: "✓ Проверено диспетчером",
			bsTriageRequiredHint: "Перед подключением и первым запуском диспетчер проверяет права и роли команды под задачу.",
			bsTriageDraftWait: "Черновик открыт в Team Studio. После публикации здесь автоматически подставится новая версия.",
			bsTriageMatchBadge: "✓ Команда подходит",
			bsTriageNeedCreateBadge: "⚠ Нужна новая команда",
			bsWaitingTriage: "Ждёт ИИ-триажа",
			bsQueuedWip: "Очередь WIP",
			bsOpenChat: "Чат модели",
			bsOpenStageChat: "Чат этапа",
			bsApprovalTitle: "Требуется подтверждение инструмента в чате",
			bsApprovalHint: "Модель приостановлена перед вызовом защищённого действия. Откройте чат сессии, чтобы подтвердить или отклонить.",
			bsApprovalJumpBtn: "Открыть чат и подтвердить",
			bsWipQueuedTitle: "Карточка ждёт свободный слот WIP",
			bsWipQueuedHint: "Запуск начнётся автоматически в порядке очереди, как только освободится слот.",
			bsWipCwdConflictHint: "Другая пишущая карточка сейчас работает в этой рабочей папке. Дождитесь завершения или включите изолированную ветку Git worktree.",
			bsWipForceStart: "Запустить вне очереди",
			bsProjectWipLabel: "WIP проекта",
			bsTeamWipLabel: "WIP команды",
			bsWipUnlimited: "∞ (без лимита)",
			bsSettingsWipTitle: "Team Studio · Лимиты WIP по проектам",
			bsSettingsWipDesc: "Ограничивает число одновременно выполняемых карточек по каждому проекту. Лимит по команде задаётся в Team Studio → Команды → Лимиты.",
			bsSettingsNoProjects: "На доске пока нет карточек с проектами.",
			bsAwaitingTeamPublish: "Ждёт публикации команды",
			bsAwaitingTeamSelect: "Команда не выбрана",
			bsCloneCard: "⧉ На основе",
			bsClonedNotice: "Создана копия во «Входящих»:",
			bsGitTitle: "Git-репозиторий и изолированная ветка (worktree)",
			bsGitEnable: "Разрабатывать в отдельной ветке (git worktree — для параллельных карточек)",
			bsGitRepoRoot: "Путь к Git-репозиторию",
			bsGitBaseRef: "Базовая ветка (откуда почковать)",
			bsGitBranch: "Имя ветки карточки (необязательно)",
			bsGitBranchAuto: "Авто: ts-<id>-<название>",
			bsGitAutoCommit: "Авто-коммит незафиксированных правок в ветку",
			bsGitCleanupDone: "Удалять папку worktree после Done (оставляя ветку для merge)",
			bsGitNotRepo: "Папка не является Git-репозиторием",
			bsGitCopyMerge: "📋 Скопировать промпт для вливания ветки",
			bsGitCopiedMerge: "Промпт для вливания ветки скопирован в буфер обмена",
			bsGitCleanupBtn: "🧹 Убрать папку worktree",
			bsGitCleanedNotice: "Папка worktree удалена, ветка сохранена в репозитории",
			bsGitWtRemoved: "worktree очищен · ветка сохранена",
			bsCheckGateBadge: "⚙ Проверка",
			bsCheckPassBadge: "✓ Проверка OK",
			bsCheckFailBadge: "✗ Ошибка проверки",
			bsGitCleanupCommand: "Команда очистки после удаления worktree (необязательно)",
			bsGitCleanupCmdPlaceholder: "Напр.: docker compose down --volumes или ./scripts/cleanup.sh",
			bsGitCleanupHelp: "Выполняется в корне основного репозитория после удаления папки worktree (требуется политика «Доверенные процессы»). Переменные: DSH_REPO_ROOT, DSH_WORKTREE_PATH, DSH_CARD_BRANCH, DSH_CARD_ID.",
			bsGitCleanupOk: "✓ Очистка OK",
			bsGitCleanupFail: "⚠ Ошибка очистки",
			bsGitCleanupTimeout: "Таймаут очистки (сек)",
			bsOutputSummary: "Вывод команды",
			bsTimeoutShort: "таймаут",
			bsTrustedExecPolicyWarn: "⚠ Команды проверки и очистки выполняются только для команд с политикой «Доверенные процессы».",
			bsAcceptAnywayWarn: "Автоматическая проверка не пройдена — рекомендуется отправить на доработку или проверить лог перед приёмкой.",
			bsLeadAcceptBadge: "Тимлид: accept",
			bsChatShort: "чат",
			bsActiveCountLabel: "активных",
			bsMaxShort: "макс.",
			bsAiDispatcher: "ИИ-диспетчер",
			bsAutoTriage: "Авто-триаж",
			bsPhaseWaitAnswer: "💬 Ждёт ответа",
			bsPhaseWaitApproval: "⚠ Подтвердите",
			bsPhaseWaitStageApproval: "✋ Согласуйте этап",
			bsPhaseBlockedDeps: "Ждёт зависимостей",
			bsPhaseLeadPlan: "План лида",
			bsPhaseLeadSynthesis: "Синтез лида",
			bsPhaseLeadGate: "Проверка лида",
			bsPhaseStage: "Этап",
			bsPhaseStopped: "Остановлено",
			bsPhaseFailed: "Ошибка",
			bsCommitsShort: "комм.",
			bsFilesShort: "файл.",
			bsTriagePublishedReady: "Опубликована новая команда",
			bsCanConfirmStart: "Можно подтверждать запуск."
		},
		en: {
			bsSectionTitle: "Agent team & pipeline",
			bsOpenStudio: "Open Team Studio ↗",
			bsTeam: "Team",
			bsSelectTeam: "Select published team",
			bsNoTeams: "No published teams yet — create and publish one in Team Studio",
			bsPipeline: "Stage scenario",
			bsAttachTeam: "Attach team",
			bsSaveSettings: "Save card settings",
			bsSaved: "Card settings saved",
			bsStartPipeline: "▶ Start pipeline",
			bsStopPipeline: "⏹ Stop",
			bsOpenSession: "Open role session ↗",
			bsRoleMapping: "Role assignment per stage",
			bsDefaultRole: "Default",
			bsCriteria: "Acceptance criteria",
			bsCriteriaVis: "Criteria visibility",
			bsVisLeadOnly: "Lead only (anti-gaming)",
			bsVisAll: "All stage roles",
			bsPolicy: "Completion policy",
			bsPolicyReview: "Human review → Done",
			bsPolicyAuto: "Lead auto-accept → Done",
			bsMaxRework: "Max rework rounds",
			bsAutoStart: "Auto-start on To Do",
			bsMemory: "Project memory (.dsh/PROJECT_MEMORY.md)",
			bsDependsOn: "Dependencies (wait until Done)",
			bsNoOtherCards: "No other cards on this board yet",
			bsConfigToggle: "Team, stage roles, criteria & dependencies",
			bsWaitingAnswer: "Role is waiting for your answer",
			bsAnswerPlaceholder: "Type an answer for the active role…",
			bsSendAnswer: "Send answer",
			bsStageApprovalTitle: "Human stage approval required",
			bsApproveStageNote: "Optional note for next stage",
			bsApproveStage: "✓ Approve stage & continue",
			bsWaitingReviewTitle: "Work complete — awaiting review",
			bsAcceptDone: "✓ Accept → Done",
			bsReworkBtn: "↩ Send to rework",
			bsReworkReason: "Rework instructions",
			bsReworkStage: "Restart from stage",
			bsArtifacts: "Stage artifacts",
			bsReadFull: "Read report",
			bsHideFull: "Hide",
			bsRetryRead: "Retry read",
			bsArtifactNotPersisted: "Not persisted on disk",
			bsConsults: "Teammate consultations",
			bsBlockedBy: "Waiting for dependencies",
			bsReworkBadge: "Rework",
			bsReviewBadge: "In review",
			bsTokens: "tokens",
			bsModeAnalysis: "analysis only",
			bsModeEdit: "project edit",
			bsModeTrusted: "trusted exec",
			bsBadgeReadOnly: "read-only",
			bsBadgeGateLead: "lead gate",
			bsBadgeGateHuman: "approval",
			bsResultTitle: "Team summary",
			bsUnsavedHint: "Unsaved settings",
			bsResetChanges: "Reset",
			bsVerdictTitle: "Lead verdict",
			bsVerdictAccept: "Accepted",
			bsVerdictRework: "Rework",
			bsAutoReworkStage: "Restart from stage: pipeline default",
			bsCardStatus_backlog: "Backlog",
			bsCardStatus_todo: "To Do",
			bsCardStatus_running: "In progress",
			bsCardStatus_in_progress: "In progress",
			bsCardStatus_done: "✓ Done",
			bsCardStatus_failed: "Failed",
			bsCardStatus_blocked: "Blocked",
			bsFinalStepReview: "Review",
			bsFinalStepHuman: "Human review",
			bsRoundCounter: "Rework round",
			bsAnswerReady: "Answered",
			bsTriageEvaluate: "✨ 1. Evaluate with Dispatcher",
			bsTriageEvaluating: "⏳ Dispatcher analyzing task…",
			bsTriageReevaluate: "↻ Re-evaluate",
			bsTriageConfirmAttach: "✓ 2. Confirm & attach team",
			bsTriageConfirmStart: "✓ 2. Confirm & start pipeline",
			bsTriageCreateDraft: "✨ Create draft in Team Studio →",
			bsTriageCreatingDraft: "Creating draft…",
			bsTriageVerifiedPill: "✓ Verified by Dispatcher",
			bsTriageRequiredHint: "Before attaching or first start, Dispatcher verifies that the team policy and roles fit this task.",
			bsTriageDraftWait: "Draft opened in Team Studio. Once published, the new revision will auto-select here.",
			bsTriageMatchBadge: "✓ Team fits",
			bsTriageNeedCreateBadge: "⚠ New team needed",
			bsWaitingTriage: "Waiting for AI triage",
			bsQueuedWip: "Queued (WIP)",
			bsOpenChat: "Model chat",
			bsOpenStageChat: "Stage chat",
			bsApprovalTitle: "Tool approval required in chat",
			bsApprovalHint: "The model paused before running a guarded action. Open the session chat to allow or deny.",
			bsApprovalJumpBtn: "Open chat to approve",
			bsWipQueuedTitle: "Card queued by WIP limit",
			bsWipQueuedHint: "Execution will start automatically in FIFO order when a WIP slot opens.",
			bsWipCwdConflictHint: "Another write-capable card is currently active in this working directory. Wait until it finishes or enable an isolated Git worktree branch.",
			bsWipForceStart: "Start anyway",
			bsProjectWipLabel: "Project WIP",
			bsTeamWipLabel: "Team WIP",
			bsWipUnlimited: "∞ (unlimited)",
			bsSettingsWipTitle: "Team Studio · Project WIP limits",
			bsSettingsWipDesc: "Limits concurrently running cards per project. Per-team limits are configured in Team Studio → Teams → Limits.",
			bsSettingsNoProjects: "No project cards on the board yet.",
			bsAwaitingTeamPublish: "Awaiting team publication",
			bsAwaitingTeamSelect: "Team not selected",
			bsCloneCard: "⧉ Duplicate with team",
			bsClonedNotice: "Created copy in Backlog:",
			bsGitTitle: "Git repository & isolated branch (worktree)",
			bsGitEnable: "Develop in an isolated Git worktree branch (parallel execution)",
			bsGitRepoRoot: "Git repository path",
			bsGitBaseRef: "Base branch / ref",
			bsGitBranch: "Card branch name (optional)",
			bsGitBranchAuto: "Auto: ts-<id>-<slug>",
			bsGitAutoCommit: "Auto-commit uncommitted edits to card branch",
			bsGitCleanupDone: "Remove worktree folder on Done (keep branch for merge)",
			bsGitNotRepo: "Directory is not a Git repository",
			bsGitCopyMerge: "📋 Copy merge prompt for chat",
			bsGitCopiedMerge: "Merge prompt copied to clipboard",
			bsGitCleanupBtn: "🧹 Clean up worktree folder",
			bsGitCleanedNotice: "Worktree folder removed, Git branch preserved",
			bsGitWtRemoved: "worktree cleaned · branch kept",
			bsCheckGateBadge: "⚙ Check",
			bsCheckPassBadge: "✓ Check OK",
			bsCheckFailBadge: "✗ Check failed",
			bsGitCleanupCommand: "Cleanup command after worktree removal (optional)",
			bsGitCleanupCmdPlaceholder: "e.g. docker compose down --volumes or ./scripts/cleanup.sh",
			bsGitCleanupHelp: "Runs in the main repository root after the worktree folder is removed (requires \"Trusted processes\" policy). Env: DSH_REPO_ROOT, DSH_WORKTREE_PATH, DSH_CARD_BRANCH, DSH_CARD_ID.",
			bsGitCleanupOk: "✓ Cleanup OK",
			bsGitCleanupFail: "⚠ Cleanup failed",
			bsGitCleanupTimeout: "Cleanup timeout (sec)",
			bsOutputSummary: "Command output",
			bsTimeoutShort: "timeout",
			bsTrustedExecPolicyWarn: "⚠ Check and cleanup commands only execute for teams with policy \"Trusted processes\".",
			bsAcceptAnywayWarn: "Automated check failed — send to rework or review the check log before accepting.",
			bsLeadAcceptBadge: "Lead: accept",
			bsChatShort: "chat",
			bsActiveCountLabel: "active",
			bsMaxShort: "max",
			bsAiDispatcher: "AI Dispatcher",
			bsAutoTriage: "Auto-triage",
			bsPhaseWaitAnswer: "💬 Waiting for reply",
			bsPhaseWaitApproval: "⚠ Approve tool",
			bsPhaseWaitStageApproval: "✋ Approve stage",
			bsPhaseBlockedDeps: "Waiting on deps",
			bsPhaseLeadPlan: "Lead plan",
			bsPhaseLeadSynthesis: "Lead synthesis",
			bsPhaseLeadGate: "Lead gate",
			bsPhaseStage: "Stage",
			bsPhaseStopped: "Stopped",
			bsPhaseFailed: "Failed",
			bsCommitsShort: "comm.",
			bsFilesShort: "files",
			bsTriagePublishedReady: "Published new team",
			bsCanConfirmStart: "Ready to confirm start."
		}
	};
	function buildClientMergePrompt({ title = "", cardId = "", git = {}, summary = "" } = {}) {
		const repoRoot = git?.repoRoot || "";
		const branch = git?.branch || "";
		const baseRef = git?.baseRef || "main";
		const baseShort = git?.baseSha ? String(git.baseSha).slice(0, 10) : "";
		const headShort = git?.headSha ? String(git.headSha).slice(0, 10) : "";
		return [
			`Нужно проверить и влить готовую ветку разработки карточки${cardId ? ` ${cardId}` : ""}${title ? ` («${title}»)` : ""}.`,
			repoRoot ? `- Репозиторий: \`${repoRoot}\`` : "",
			branch ? `- Ветка разработки: \`${branch}\`${headShort ? ` (HEAD \`${headShort}\`, коммитов: ${git.commitsAhead ?? 0})` : ""}` : "",
			`- Целевая базовая ветка: \`${baseRef}\`${baseShort ? ` (отпочкована от \`${baseShort}\`)` : ""}`,
			summary ? `\nКраткий итог команды:\n${String(summary).trim().slice(0, 1200)}` : "",
			branch ? `\nПроверь \`git log ${baseRef}..${branch}\` и \`git diff ${baseRef}...${branch}\`, убедись в отсутствии конфликтов и слей ветку \`${branch}\` в \`${baseRef}\`.` : ""
		].filter(Boolean).join("\n");
	}
	function copyTextToClipboard(text) {
		try {
			if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) return navigator.clipboard.writeText(text).then(() => true).catch(() => false);
		} catch {}
		return Promise.resolve(false);
	}
	const DRAFT2_BOARD_CSS = `
:root, [data-dsh-taskboard-view] {
  --ts-bs-accent: var(--dsw-alias-brand-primary, #2563eb);
  --ts-bs-ok: var(--dsw-alias-state-success-primary, #059669);
  --ts-bs-warn: var(--dsw-alias-state-warning-primary, #b45309);
  --ts-bs-err: var(--dsw-alias-state-error-primary, #dc2626);
  --ts-bs-muted: var(--dsw-alias-label-secondary, #6b7280);
}
body[data-ds-dark-theme]:not([data-ds-dark-theme="false"]),
[data-ds-dark-theme]:not([data-ds-dark-theme="false"]),
[data-theme="dark"] {
  --ts-bs-accent: var(--dsw-alias-brand-primary, #60a5fa);
  --ts-bs-ok: var(--dsw-alias-state-success-primary, #34d399);
  --ts-bs-warn: var(--dsw-alias-state-warning-primary, #fbbf24);
  --ts-bs-err: var(--dsw-alias-state-error-primary, #f87171);
  --ts-bs-muted: var(--dsw-alias-label-secondary, #94a3b8);
}
@media (min-width: 720px) {
  [data-dsh-taskboard-view] [data-state]:has(> [role="dialog"] [data-ts-detail]) {
    justify-content: flex-end !important;
    align-items: stretch !important;
    background: rgba(0, 0, 0, 0.16) !important;
  }
  [data-dsh-taskboard-view] [role="dialog"]:has([data-ts-detail]) {
    width: min(680px, 60vw, 96vw) !important;
    min-width: min(420px, 92vw) !important;
    height: 100vh !important;
    max-height: 100vh !important;
    border-radius: 14px 0 0 14px !important;
    border-top: 0 !important;
    border-right: 0 !important;
    border-bottom: 0 !important;
  }
}
[data-dsh-taskboard-view] [data-detail-layout="columns"]:has([data-ts-detail]) {
  grid-template-columns: minmax(0, 1fr) !important;
}
[data-dsh-taskboard-view] [data-detail-column="content"] > [data-ts-detail] {
  order: -1;
  margin-top: 0 !important;
}
`;
	const CARD_DECORATION_CSS = `
:root, [data-dsh-taskboard-view] {
  --ts-bs-accent: var(--dsw-alias-brand-primary, #2563eb);
  --ts-bs-ok: var(--dsw-alias-state-success-primary, #059669);
  --ts-bs-warn: var(--dsw-alias-state-warning-primary, #b45309);
  --ts-bs-err: var(--dsw-alias-state-error-primary, #dc2626);
  --ts-bs-muted: var(--dsw-alias-label-secondary, #6b7280);
}
body[data-ds-dark-theme]:not([data-ds-dark-theme="false"]),
[data-ds-dark-theme]:not([data-ds-dark-theme="false"]),
[data-theme="dark"] {
  --ts-bs-accent: var(--dsw-alias-brand-primary, #60a5fa);
  --ts-bs-ok: var(--dsw-alias-state-success-primary, #34d399);
  --ts-bs-warn: var(--dsw-alias-state-warning-primary, #fbbf24);
  --ts-bs-err: var(--dsw-alias-state-error-primary, #f87171);
  --ts-bs-muted: var(--dsw-alias-label-secondary, #94a3b8);
}
[data-dsh-taskboard-view] [data-dsh-part="card"] span:has(> [data-ts-card-decoration]) {
  display: flex !important;
  flex: 1 1 100% !important;
  width: 100% !important;
  max-width: 100% !important;
  min-width: 0 !important;
  box-sizing: border-box !important;
}
[data-dsh-taskboard-view] [data-dsh-part="card"] > span:has(> span > [data-ts-card-decoration]) {
  flex-wrap: wrap !important;
  min-width: 0 !important;
}
`;
	function ensureCardDecorationStyles() {
		if (typeof document === "undefined" || !document.head) return;
		if (document.getElementById("ts-card-decoration-css")) return;
		const styleEl = document.createElement("style");
		styleEl.id = "ts-card-decoration-css";
		styleEl.textContent = CARD_DECORATION_CSS;
		document.head.appendChild(styleEl);
	}
	const BOX = {
		background: "var(--dsw-alias-bg-base, Canvas)",
		border: "1px solid rgba(37,99,235,0.32)",
		borderTop: "3px solid var(--ts-bs-accent, #2563eb)",
		borderRadius: "12px",
		padding: "14px 16px",
		marginTop: "12px",
		display: "flex",
		flexDirection: "column",
		gap: "10px",
		fontSize: "13px",
		boxShadow: "0 4px 14px rgba(37,99,235,0.07)",
		color: "var(--dsw-alias-label-primary, inherit)"
	};
	const PILL = (bg = "var(--dsw-alias-bg-layer-2, rgba(128,128,128,0.12))", fg = "var(--dsw-alias-label-primary, inherit)", border = "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.18))") => ({
		display: "inline-flex",
		alignItems: "center",
		gap: "5px",
		padding: "2px 8px",
		borderRadius: "999px",
		fontSize: "11px",
		lineHeight: "16px",
		background: bg,
		color: fg,
		border,
		fontWeight: 500,
		maxWidth: "100%",
		minWidth: 0,
		overflow: "hidden",
		textOverflow: "ellipsis",
		whiteSpace: "nowrap",
		boxSizing: "border-box"
	});
	const BTN = (kind = "secondary") => {
		const mode = kind === true || kind === "primary" ? "primary" : kind === "danger" ? "danger" : "secondary";
		if (mode === "primary") return {
			padding: "6px 13px",
			borderRadius: "8px",
			border: "1px solid #1d4ed8",
			background: "linear-gradient(180deg, #3b82f6, #2563eb)",
			color: "#ffffff",
			cursor: "pointer",
			fontSize: "12px",
			fontWeight: 600,
			boxShadow: "0 2px 6px rgba(37,99,235,0.24)"
		};
		if (mode === "danger") return {
			padding: "6px 12px",
			borderRadius: "7px",
			border: "1px solid var(--dsw-alias-state-error-primary, #dc2626)",
			background: "var(--dsw-alias-bg-layer-2, transparent)",
			color: "var(--dsw-alias-state-error-primary, #dc2626)",
			cursor: "pointer",
			fontSize: "12px",
			fontWeight: 500
		};
		return {
			padding: "6px 12px",
			borderRadius: "7px",
			border: "1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.28))",
			background: "var(--dsw-alias-bg-layer-2, rgba(128,128,128,0.08))",
			color: "var(--dsw-alias-label-primary, inherit)",
			cursor: "pointer",
			fontSize: "12px",
			fontWeight: 500
		};
	};
	const INPUT = {
		width: "100%",
		boxSizing: "border-box",
		padding: "7px 10px",
		borderRadius: "7px",
		border: "1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.32))",
		background: "var(--dsw-alias-bg-base, Canvas)",
		color: "var(--dsw-alias-label-primary, CanvasText)",
		font: "inherit"
	};
	const TEXT_ERROR = {
		color: "var(--ts-bs-err, #dc2626)",
		fontSize: "12px"
	};
	const TEXT_SUCCESS = {
		color: "var(--ts-bs-ok, #059669)",
		fontSize: "12px"
	};
	const policyModeLabel = (mode, t) => {
		if (mode === "analysis") return t("bsModeAnalysis");
		if (mode === "project-edit") return t("bsModeEdit");
		if (mode === "trusted-exec" || mode === "trusted") return t("bsModeTrusted");
		return String(mode ?? "");
	};
	const cardStatusLabel = (status, t) => {
		const key = `bsCardStatus_${String(status ?? "").toLowerCase()}`;
		const translated = t(key);
		return translated && translated !== key ? translated : String(status ?? "");
	};
	const normalizeCwdString = (raw) => {
		const trimmed = String(raw ?? "").trim().replace(/[\\/]+$/, "");
		if (!trimmed) return "";
		const slashed = trimmed.replace(/\\/g, "/");
		return /^[A-Za-z]:/.test(slashed) ? slashed.toLowerCase() : slashed;
	};
	const resolveClientProjectKey = ({ workspaceId = "", cwd = "", catalog = {} } = {}) => {
		if (workspaceId && catalog?.wip?.workspaceProjectKeys?.[workspaceId]) return catalog.wip.workspaceProjectKeys[workspaceId];
		const norm = normalizeCwdString(cwd);
		if (norm) return `cwd:${norm}`;
		return workspaceId ? `ws:${workspaceId}` : "";
	};
	const phaseBadgeText = (run, t) => {
		if (!run?.phase) return null;
		if (run.phase === "queued_wip") return {
			text: run.wipReason || t("bsQueuedWip"),
			bg: "rgba(107,114,128,0.16)",
			dot: "var(--ts-bs-muted, #6b7280)",
			border: "1px solid rgba(107,114,128,0.34)",
			kind: "queue"
		};
		if (run.phase === "waiting_triage") return {
			text: t("bsWaitingTriage"),
			bg: "rgba(217,119,6,0.18)",
			dot: "var(--ts-bs-warn, #d97706)",
			border: "1px solid rgba(217,119,6,0.40)",
			attention: true
		};
		if (run.phase === "waiting_answer") return {
			text: t("bsPhaseWaitAnswer"),
			bg: "rgba(217,119,6,0.20)",
			dot: "var(--ts-bs-warn, #d97706)",
			border: "1px solid rgba(217,119,6,0.46)",
			attention: true,
			urgent: true
		};
		if (run.phase === "waiting_approval") {
			const toolLabel = run.waitingDetail?.tool ? `: ${run.waitingDetail.tool}` : "";
			return {
				text: `${t("bsPhaseWaitApproval")}${toolLabel}`,
				bg: "rgba(217,119,6,0.22)",
				dot: "var(--ts-bs-warn, #d97706)",
				border: "1px solid rgba(217,119,6,0.52)",
				attention: true,
				urgent: true
			};
		}
		if (run.phase === "waiting_stage_approval") return {
			text: t("bsPhaseWaitStageApproval"),
			bg: "rgba(217,119,6,0.20)",
			dot: "var(--ts-bs-warn, #d97706)",
			border: "1px solid rgba(217,119,6,0.46)",
			attention: true,
			urgent: true
		};
		if (run.phase === "waiting_review" || run.reviewPending) return {
			text: t("bsReviewBadge"),
			bg: "rgba(37,99,235,0.16)",
			dot: "var(--ts-bs-accent, #2563eb)",
			border: "1px solid rgba(37,99,235,0.38)",
			attention: true
		};
		if (run.phase === "blocked_by_dependencies") return {
			text: t("bsPhaseBlockedDeps"),
			bg: "var(--dsw-alias-bg-layer-2, rgba(128,128,128,0.16))",
			dot: "var(--ts-bs-muted, #6b7280)",
			border: "1px solid transparent"
		};
		if (run.phase === "lead_plan") return {
			text: t("bsPhaseLeadPlan"),
			bg: "rgba(37,99,235,0.16)",
			dot: "var(--ts-bs-accent, #2563eb)",
			border: "1px solid transparent"
		};
		if (run.phase === "lead_synthesis") return {
			text: t("bsPhaseLeadSynthesis"),
			bg: "rgba(37,99,235,0.16)",
			dot: "var(--ts-bs-accent, #2563eb)",
			border: "1px solid transparent"
		};
		if (run.phase === "check_gate") return {
			text: t("bsCheckGateBadge"),
			bg: "rgba(37,99,235,0.16)",
			dot: "var(--ts-bs-accent, #2563eb)",
			border: "1px solid transparent"
		};
		if (run.phase === "lead_gate") return {
			text: t("bsPhaseLeadGate"),
			bg: "rgba(37,99,235,0.16)",
			dot: "var(--ts-bs-accent, #2563eb)",
			border: "1px solid transparent"
		};
		if (run.phase === "running" && run.active) {
			const idx = Number(run.stageIndex ?? 0) + 1;
			const total = Number(run.stageCount ?? 1);
			return {
				text: `${t("bsPhaseStage")} ${idx}/${total}${run.activeRole ? ` · ${run.activeRole}` : ""}`,
				bg: "rgba(16,185,129,0.16)",
				dot: "var(--ts-bs-ok, #10b981)",
				border: "1px solid transparent"
			};
		}
		if (run.phase === "stopped") return {
			text: t("bsPhaseStopped"),
			bg: "rgba(220,38,38,0.14)",
			dot: "var(--ts-bs-err, #dc2626)",
			border: "1px solid rgba(220,38,38,0.32)"
		};
		if (run.phase === "failed" || run.phase === "error") return {
			text: t("bsPhaseFailed"),
			bg: "rgba(220,38,38,0.14)",
			dot: "var(--ts-bs-err, #dc2626)",
			border: "1px solid rgba(220,38,38,0.36)"
		};
		return null;
	};
	function createBoardSeats({ React, h, t, call, getBoardService, openSession, openStudio, preserveActivePanelDuring }) {
		const TerminalIcon = ({ size = 12 } = {}) => h("svg", {
			width: size,
			height: size,
			viewBox: "0 0 16 16",
			fill: "none",
			stroke: "currentColor",
			strokeWidth: 1.75,
			strokeLinecap: "round",
			strokeLinejoin: "round",
			"aria-hidden": true
		}, h("polyline", { points: "4 5 7.5 8 4 11" }), h("line", {
			x1: 8.5,
			y1: 11,
			x2: 12,
			y2: 11
		}));
		function useBoardSnapshot() {
			const svc = getBoardService?.();
			const [snap, setSnap] = React.useState(() => svc?.snapshot?.() ?? {
				tasks: [],
				extensions: {}
			});
			React.useEffect(() => {
				const currentSvc = getBoardService?.();
				if (!currentSvc) return void 0;
				setSnap(currentSvc.snapshot?.() ?? {
					tasks: [],
					extensions: {}
				});
				return currentSvc.subscribe?.((next) => setSnap(next ?? currentSvc.snapshot?.() ?? {
					tasks: [],
					extensions: {}
				}));
			}, [svc]);
			return snap;
		}
		function CardDecoration({ task }) {
			ensureCardDecorationStyles();
			const snap = useBoardSnapshot();
			const ext = task?.integrations?.["team-studio"];
			if (!ext?.teamRevisionId) {
				if (!ext?.pendingTeamDraftId) return null;
				return h("div", {
					"data-ts-card-decoration": "true",
					"data-ts-card-pending-team": ext.pendingTeamDraftId,
					style: {
						display: "flex",
						flexWrap: "wrap",
						gap: "4px",
						marginTop: "6px",
						width: "100%",
						maxWidth: "100%",
						minWidth: 0,
						boxSizing: "border-box"
					}
				}, h("span", { style: PILL("rgba(245,158,11,0.16)", "var(--ts-bs-warn, #b45309)", "1px solid rgba(245,158,11,0.40)") }, `⏳ ${t("bsAwaitingTeamPublish")}`));
			}
			const catalog = snap?.extensions?.["team-studio"] ?? {};
			const team = (catalog.teams ?? []).find((item) => item.id === ext.teamRevisionId);
			const pipeline = [...catalog.pipelines ?? BUILTIN_PIPELINES].find((item) => item.id === (ext.pipelineId || "preset:quick"));
			const run = ext.run ?? {};
			const unmetDeps = (Array.isArray(ext.dependsOn) ? ext.dependsOn : []).map((depId) => (snap?.tasks ?? []).find((item) => item.id === depId)).filter((depTask) => depTask && depTask.status !== "done");
			const totalStages = Number(run.stageCount ?? (Array.isArray(pipeline?.stages) ? pipeline.stages.length : 0));
			const currentIdx = Number(run.stageIndex ?? -1);
			const currentStageObj = Array.isArray(pipeline?.stages) && currentIdx >= 0 ? pipeline.stages[currentIdx] : null;
			const stageTitle = run.stageTitle || currentStageObj?.title || "";
			const isWaitPhase = run.reviewPending || run.phase === "waiting_review" || run.phase === "waiting_stage_approval" || run.phase === "waiting_answer" || run.phase === "waiting_approval";
			const showProgress = totalStages >= 1;
			const badge = phaseBadgeText(run, t);
			const stageChip = currentIdx >= 0 && totalStages >= 1 && stageTitle && run.phase !== "running" ? `${currentIdx + 1}/${totalStages} · ${stageTitle}` : null;
			const targetSessionId = run.activeSessionId || run.lastSessionId || "";
			const targetSessionRole = run.activeRole || run.lastSessionRole || "";
			const needsHighlight = Boolean(badge?.attention || badge?.urgent);
			const cardBranch = run.git?.branch || (ext.git?.enabled ? ext.git.branch || "worktree" : "");
			const cardCommits = Number(run.git?.commitsAhead ?? 0);
			return h("div", {
				"data-ts-card-decoration": "true",
				...needsHighlight ? { "data-ts-card-attention": String(run.phase || "waiting") } : {},
				style: {
					display: "flex",
					flexDirection: "column",
					gap: "5px",
					marginTop: "6px",
					width: "100%",
					maxWidth: "100%",
					minWidth: 0,
					boxSizing: "border-box",
					...badge?.urgent ? {
						padding: "6px 7px",
						borderRadius: "8px",
						background: "rgba(217,119,6,0.08)",
						border: "1px solid rgba(217,119,6,0.36)"
					} : {}
				}
			}, (badge || stageChip || cardBranch || unmetDeps.length > 0 || run.reviewPending && run.leadVerdict?.decision === "accept" || Number(run.reworkRound ?? 0) > 0 || targetSessionId) && h("div", { style: {
				display: "flex",
				alignItems: "center",
				justifyContent: "space-between",
				gap: "4px",
				flexWrap: "wrap",
				width: "100%",
				maxWidth: "100%",
				minWidth: 0
			} }, h("div", { style: {
				display: "flex",
				alignItems: "center",
				gap: "4px",
				flexWrap: "wrap",
				flex: "1 1 auto",
				minWidth: 0,
				maxWidth: "100%"
			} }, ...unmetDeps.slice(0, 2).map((dep) => h("span", {
				key: dep.id,
				style: PILL("rgba(245,158,11,0.16)", "var(--ts-bs-warn, #b45309)", "1px solid rgba(245,158,11,0.38)")
			}, `⏳ ${String(dep.title || dep.id).slice(0, 22)}`)), badge && h("span", { style: PILL(badge.bg ?? "rgba(37,99,235,0.14)", "var(--dsw-alias-label-primary, inherit)", badge.border ?? "1px solid transparent") }, h("span", { style: {
				width: "6px",
				height: "6px",
				borderRadius: "50%",
				background: badge.dot,
				display: "inline-block"
			} }), badge.text), stageChip && h("span", { style: PILL("var(--dsw-alias-bg-layer-2, rgba(128,128,128,0.10))", "var(--dsw-alias-label-secondary, inherit)") }, stageChip), cardBranch && h("span", {
				"data-ts-card-branch": cardBranch,
				title: run.git?.repoRoot ? `${run.git.repoRoot} · ${cardBranch}` : cardBranch,
				style: PILL("rgba(16,185,129,0.13)", "var(--ts-bs-ok, #059669)", "1px solid rgba(16,185,129,0.34)")
			}, `🌿 ${cardBranch.length > 24 ? `${cardBranch.slice(0, 22)}…` : cardBranch}${cardCommits > 0 ? ` +${cardCommits}` : ""}`), run.checkResult && run.checkResult.ok === false && h("span", { style: PILL("rgba(220,38,38,0.16)", "var(--ts-bs-err, #dc2626)", "1px solid rgba(220,38,38,0.40)") }, run.checkResult.timedOut ? `${t("bsCheckFailBadge")} (${t("bsTimeoutShort")})` : t("bsCheckFailBadge")), run.reviewPending && run.leadVerdict?.decision === "accept" && h("span", { style: PILL("rgba(16,185,129,0.16)", "var(--ts-bs-ok, #059669)", "1px solid rgba(16,185,129,0.35)") }, t("bsLeadAcceptBadge")), Number(run.reworkRound ?? 0) > 0 && h("span", { style: PILL("rgba(217,119,6,0.16)") }, `↻ #${run.reworkRound}`)), targetSessionId && typeof openSession === "function" && h("button", {
				type: "button",
				"data-ts-open-session": targetSessionId,
				title: `${t("bsOpenStageChat")}${targetSessionRole ? ` (${targetSessionRole})` : ""}`,
				onClick: (e) => {
					e.stopPropagation();
					openSession(targetSessionId);
				},
				style: {
					display: "inline-flex",
					alignItems: "center",
					gap: "4px",
					borderRadius: "6px",
					border: badge?.urgent ? "1px solid rgba(217,119,6,0.55)" : "1px solid rgba(59,130,246,0.38)",
					background: badge?.urgent ? "rgba(217,119,6,0.16)" : run.active ? "rgba(59,130,246,0.12)" : "var(--dsw-alias-bg-base, Canvas)",
					padding: "2px 7px",
					fontSize: "11px",
					lineHeight: "15px",
					fontWeight: 600,
					color: badge?.urgent ? "var(--ts-bs-warn, #d97706)" : "var(--ts-bs-accent, #2563eb)",
					cursor: "pointer",
					flexShrink: 0,
					maxWidth: "100%",
					minWidth: 0,
					overflow: "hidden",
					textOverflow: "ellipsis",
					whiteSpace: "nowrap"
				}
			}, h(TerminalIcon, { size: 12 }), targetSessionRole || t("bsOpenChat"))), showProgress && h("div", {
				style: {
					display: "flex",
					gap: "4px",
					width: "100%",
					alignItems: "center"
				},
				"aria-label": `Этапы ${Math.max(0, currentIdx + 1)}/${totalStages}`
			}, ...Array.from({ length: totalStages }, (_, i) => {
				const isFailedPhase = run.phase === "failed" || run.phase === "error";
				const checkFailedHere = Boolean(run.checkResult && run.checkResult.ok === false && (currentIdx === i || run.reviewPending && i === totalStages - 1));
				const done = run.phase === "done" || !checkFailedHere && (run.reviewPending ? i < totalStages - 1 : currentIdx > i && !isFailedPhase);
				const waitHere = !checkFailedHere && isWaitPhase && (currentIdx === i || run.reviewPending && i === totalStages - 1);
				const active = !done && !waitHere && (checkFailedHere || currentIdx === i && (run.active || run.phase === "lead_gate" || isFailedPhase));
				return h("span", {
					key: i,
					style: {
						flex: 1,
						height: "5px",
						borderRadius: "999px",
						background: done ? "var(--dsw-alias-state-success-primary, #10b981)" : waitHere ? "var(--ts-bs-warn, #d97706)" : active ? isFailedPhase || checkFailedHere ? "var(--dsw-alias-state-error-primary, #dc2626)" : "var(--dsw-alias-brand-primary, #3b82f6)" : "var(--dsw-alias-border-l1, rgba(128,128,128,0.22))"
					}
				});
			})), h("div", {
				style: {
					display: "flex",
					alignItems: "center",
					justifyContent: "space-between",
					gap: "6px",
					fontSize: "11px",
					color: "var(--dsw-alias-label-secondary, inherit)",
					opacity: .88
				},
				title: `${team?.name ?? "Команда"}${pipeline ? ` · ${pipeline.name}` : ""}`
			}, h("span", { style: {
				overflow: "hidden",
				textOverflow: "ellipsis",
				whiteSpace: "nowrap"
			} }, team?.name ?? "Команда"), h("span", { style: { flexShrink: 0 } }, Number(run.totalUsedTokens ?? 0) > 0 ? `${run.totalUsedTokens} ток.` : `${totalStages || 1} эт.`)));
		}
		function DetailSection({ task, dispatch }) {
			const snap = useBoardSnapshot();
			const ext = task?.integrations?.["team-studio"] ?? {};
			const catalog = snap?.extensions?.["team-studio"] ?? {};
			const teams = catalog.teams ?? [];
			const pipelines = Array.isArray(catalog.pipelines) && catalog.pipelines.length > 0 ? catalog.pipelines : BUILTIN_PIPELINES;
			const allTasks = snap?.tasks ?? [];
			const run = ext.run ?? {};
			const initialTeamObj = teams.find((tm) => tm.id === (ext.teamRevisionId ?? ""));
			const [teamId, setTeamId] = React.useState(ext.teamRevisionId ?? "");
			const [pipelineId, setPipelineId] = React.useState(ext.pipelineId || initialTeamObj?.defaultPipelineId || "preset:quick");
			const [stageRoles, setStageRoles] = React.useState(ext.stageRoles ?? {});
			const [criteria, setCriteria] = React.useState(ext.criteria ?? "");
			const [criteriaVisibility, setCriteriaVisibility] = React.useState(ext.criteriaVisibility || "lead_only");
			const [policy, setPolicy] = React.useState(ext.policy || "review");
			const [maxReworkRounds, setMaxReworkRounds] = React.useState(ext.maxReworkRounds ?? 2);
			const [autoStartOnTodo, setAutoStartOnTodo] = React.useState(ext.autoStartOnTodo !== false);
			const [memoryMode, setMemoryMode] = React.useState(ext.memoryMode || "inject");
			const [dependsOn, setDependsOn] = React.useState(Array.isArray(ext.dependsOn) ? ext.dependsOn : []);
			const [dirty, setDirty] = React.useState(false);
			const [configOpen, setConfigOpen] = React.useState(false);
			const [busy, setBusy] = React.useState(false);
			const [notice, setNotice] = React.useState("");
			const [err, setErr] = React.useState("");
			const [triage, setTriage] = React.useState(null);
			const [triaging, setTriaging] = React.useState(false);
			const [creatingDraft, setCreatingDraft] = React.useState(false);
			const [pendingDraftId, setPendingDraftId] = React.useState(ext.pendingTeamDraftId || "");
			const [answerText, setAnswerText] = React.useState("");
			const [stageNote, setStageNote] = React.useState("");
			const [reworkText, setReworkText] = React.useState("");
			const [reworkStageId, setReworkStageId] = React.useState("");
			const [openArtifact, setOpenArtifact] = React.useState(null);
			const [selectedArtIdx, setSelectedArtIdx] = React.useState(0);
			const [artifactCache, setArtifactCache] = React.useState({});
			const [cwdInput, setCwdInput] = React.useState(ext.git?.repoRoot || ext.cwd || "");
			const [gitEnabled, setGitEnabled] = React.useState(Boolean(ext.git?.enabled));
			const [gitBaseRef, setGitBaseRef] = React.useState(ext.git?.baseRef || "");
			const [gitBranch, setGitBranch] = React.useState(ext.git?.branch || "");
			const [gitAutoCommit, setGitAutoCommit] = React.useState(ext.git?.autoCommit !== false);
			const [gitCleanupOnDone, setGitCleanupOnDone] = React.useState(ext.git?.cleanupOnDone !== false);
			const [gitCleanupCommand, setGitCleanupCommand] = React.useState(ext.git?.cleanupCommand || "");
			const [gitCleanupTimeout, setGitCleanupTimeout] = React.useState(String(ext.git?.cleanupTimeoutSeconds ?? 120));
			const [gitInfo, setGitInfo] = React.useState(null);
			const [lastGitTarget, setLastGitTarget] = React.useState(() => normalizeCwdString(ext.git?.repoRoot || ext.cwd || ""));
			const runArtifacts = Array.isArray(run.artifacts) ? run.artifacts : [];
			const activeArtIdx = runArtifacts.length > 0 ? Math.min(selectedArtIdx, runArtifacts.length - 1) : 0;
			const activeArt = runArtifacts[activeArtIdx] ?? null;
			const runArtifactScope = `${task?.id ?? ""}:${run?.runId ?? run?.updatedAt ?? 0}:${run?.reworkRound ?? 0}`;
			const artifactCacheKey = (art) => `${runArtifactScope}:${art?.attemptId ?? ""}:${art?.revision ?? 1}:${art?.contentHash ?? ""}:${art?.updatedAt ?? art?.createdAt ?? ""}:${art?.relativePath ?? art?.id ?? ""}`;
			React.useEffect(() => {
				setDirty(false);
				setConfigOpen(false);
				setNotice("");
				setErr("");
				setTriage(null);
				setTriaging(false);
				setCreatingDraft(false);
				setPendingDraftId(ext.pendingTeamDraftId || "");
				setSelectedArtIdx(runArtifacts.length > 0 ? runArtifacts.length - 1 : 0);
				setLastGitTarget(normalizeCwdString(ext.git?.repoRoot || ext.cwd || ""));
			}, [task?.id]);
			React.useEffect(() => {
				setOpenArtifact(null);
				setArtifactCache({});
			}, [runArtifactScope]);
			React.useEffect(() => {
				setPendingDraftId(ext.pendingTeamDraftId || "");
			}, [ext.pendingTeamDraftId]);
			React.useEffect(() => {
				if (!pendingDraftId || !teams.length) return;
				const publishedNew = [...teams].filter((tm) => tm.draftId === pendingDraftId).sort((a, b) => Number(b.revision ?? 0) - Number(a.revision ?? 0))[0];
				if (!publishedNew) return;
				setTeamId(publishedNew.id);
				setPendingDraftId("");
				if (ext.teamRevisionId !== publishedNew.id) setDirty(true);
				setTriage((curr) => ({
					...curr ?? {},
					signature: buildTriageSignature({
						title: task?.title ?? "",
						task: task?.description ?? "",
						criteria,
						cwd: ext.cwd ?? ""
					}),
					verdict: "match",
					recommendedTeamId: publishedNew.id,
					missingCapabilities: [],
					source: curr?.source ?? "heuristic",
					summary: `${t("bsTriagePublishedReady")} «${publishedNew.name} · v${publishedNew.revision}». ${t("bsCanConfirmStart")}`
				}));
			}, [
				pendingDraftId,
				teams,
				task?.id
			]);
			React.useEffect(() => {
				setSelectedArtIdx(runArtifacts.length > 0 ? runArtifacts.length - 1 : 0);
			}, [runArtifacts.length]);
			React.useEffect(() => {
				if (!task?.id || !activeArt?.relativePath || activeArt.persisted === false) return void 0;
				if (!(run.reviewPending || run.phase === "done")) return void 0;
				const cacheKey = artifactCacheKey(activeArt);
				if (artifactCache[cacheKey] !== void 0) return void 0;
				let cancelled = false;
				call("card_artifact_read", {
					cardId: task.id,
					cwd: ext.cwd,
					relativePath: activeArt.relativePath
				}).then((res) => {
					if (!cancelled) setArtifactCache((prev) => ({
						...prev,
						[cacheKey]: {
							status: "ok",
							content: res?.content ?? ""
						}
					}));
				}).catch((e) => {
					if (!cancelled) setArtifactCache((prev) => ({
						...prev,
						[cacheKey]: {
							status: "error",
							error: String(e?.message ?? e)
						}
					}));
				});
				return () => {
					cancelled = true;
				};
			}, [
				task?.id,
				runArtifactScope,
				ext.cwd,
				run.reviewPending,
				run.phase,
				activeArt?.relativePath,
				activeArt?.persisted,
				artifactCache
			]);
			React.useEffect(() => {
				if (dirty) return;
				setTeamId(ext.teamRevisionId ?? teams[0]?.id ?? "");
				setPipelineId(ext.pipelineId || "preset:quick");
				setStageRoles(ext.stageRoles ?? {});
				setCriteria(ext.criteria ?? "");
				setCriteriaVisibility(ext.criteriaVisibility || "lead_only");
				setPolicy(ext.policy || "review");
				setMaxReworkRounds(ext.maxReworkRounds ?? 2);
				setAutoStartOnTodo(ext.autoStartOnTodo !== false);
				setMemoryMode(ext.memoryMode || "inject");
				setDependsOn(Array.isArray(ext.dependsOn) ? ext.dependsOn : []);
				setCwdInput(ext.git?.repoRoot || ext.cwd || "");
				setGitEnabled(Boolean(ext.git?.enabled));
				setGitBaseRef(ext.git?.baseRef || "");
				setGitBranch(ext.git?.branch || "");
				setGitAutoCommit(ext.git?.autoCommit !== false);
				setGitCleanupOnDone(ext.git?.cleanupOnDone !== false);
				setGitCleanupCommand(ext.git?.cleanupCommand || "");
				setGitCleanupTimeout(String(ext.git?.cleanupTimeoutSeconds ?? 120));
			}, [
				dirty,
				task?.id,
				ext.teamRevisionId,
				ext.pipelineId,
				JSON.stringify(ext.stageRoles ?? {}),
				ext.criteria,
				ext.criteriaVisibility,
				ext.policy,
				ext.maxReworkRounds,
				ext.autoStartOnTodo,
				ext.memoryMode,
				JSON.stringify(ext.dependsOn ?? []),
				ext.cwd,
				JSON.stringify(ext.git ?? null),
				teams[0]?.id
			]);
			React.useEffect(() => {
				if (!gitEnabled) return void 0;
				const targetDir = String(cwdInput || ext.git?.repoRoot || ext.cwd || "").trim();
				const normalizedTarget = normalizeCwdString(targetDir);
				const repoChanged = normalizedTarget !== lastGitTarget;
				if (repoChanged) {
					setLastGitTarget(normalizedTarget);
					setGitBaseRef("");
				}
				if (!targetDir) {
					setGitInfo(null);
					return;
				}
				let cancelled = false;
				call("git_inspect", { cwd: targetDir }).then((info) => {
					if (cancelled) return;
					setGitInfo(info ?? null);
					if (info?.isGitRepo && info.defaultBaseRef && (repoChanged || !gitBaseRef)) setGitBaseRef(info.defaultBaseRef);
					else if (repoChanged && !info?.isGitRepo) setGitBaseRef("");
				}).catch(() => {
					if (!cancelled) setGitInfo(null);
				});
				return () => {
					cancelled = true;
				};
			}, [
				gitEnabled,
				cwdInput,
				ext.cwd,
				ext.git?.repoRoot
			]);
			if (!task) return null;
			const sendAction = async (action, payload = {}, successText = "") => {
				setBusy(true);
				setErr("");
				setNotice("");
				try {
					const runDispatch = () => dispatch({
						extensionId: "team-studio",
						action,
						taskId: task.id,
						payload
					});
					if (((action === "accept" || action === "approve_stage") && typeof preserveActivePanelDuring === "function" ? await preserveActivePanelDuring(runDispatch) : await runDispatch()) === false) throw new Error(`Действие «${action}» отклонено`);
					if (successText) setNotice(successText);
					if (action === "configure") setDirty(false);
					return true;
				} catch (e) {
					setErr(String(e?.message ?? e));
					return false;
				} finally {
					setBusy(false);
				}
			};
			const selectedTeam = teams.find((item) => item.id === (teamId || ext.teamRevisionId));
			const selectedPipeline = pipelines.find((item) => item.id === (pipelineId || ext.pipelineId || "preset:quick")) ?? BUILTIN_PIPELINES[0];
			const stages = Array.isArray(selectedPipeline?.stages) && selectedPipeline.stages.length > 0 ? selectedPipeline.stages : extractStagesFromWorkflow(selectedPipeline);
			const availableTeamRoles = selectedTeam ? [...(selectedTeam.roles ?? []).map((r) => r.name), ...selectedTeam.coordinator ? [selectedTeam.coordinator] : []].filter(Boolean) : [];
			const triageSignature = buildTriageSignature({
				title: task.title ?? "",
				task: task.description ?? "",
				criteria,
				cwd: ext.cwd ?? ""
			});
			const activeTriage = triage && triage.signature === triageSignature ? triage : null;
			const runDispatcherTriage = async () => {
				if (triaging || busy) return;
				setTriaging(true);
				setErr("");
				setNotice("");
				try {
					const res = await call("triage_task", {
						title: task.title ?? "",
						task: task.description || task.prompt || task.title || "",
						criteria,
						cwd: ext.cwd ?? ""
					});
					const nextCriteria = !criteria.trim() && res.suggestedCriteria ? res.suggestedCriteria : criteria;
					if (!criteria.trim() && res.suggestedCriteria) {
						setCriteria(res.suggestedCriteria);
						setDirty(true);
					}
					const nextSig = buildTriageSignature({
						title: task.title ?? "",
						task: task.description ?? "",
						criteria: nextCriteria,
						cwd: ext.cwd ?? ""
					});
					setTriage({
						...res,
						signature: nextSig
					});
					if (res.recommendedTeamId) {
						setTeamId(res.recommendedTeamId);
						setDirty(true);
					}
					if (res.recommendedPipelineId) {
						setPipelineId(res.recommendedPipelineId);
						setDirty(true);
					}
					if (res.recommendedPolicy) {
						setPolicy(res.recommendedPolicy);
						setDirty(true);
					}
				} catch (e) {
					setErr(String(e?.message ?? e));
				} finally {
					setTriaging(false);
				}
			};
			const createDraftFromBoard = async () => {
				if (!activeTriage?.proposedTeam || creatingDraft || busy) return;
				setCreatingDraft(true);
				setErr("");
				try {
					const draft = await call("triage_create_draft", { team: activeTriage.proposedTeam });
					if (draft?.id) {
						setPendingDraftId(draft.id);
						if (typeof dispatch === "function") await dispatch({
							extensionId: "team-studio",
							action: "configure",
							taskId: task.id,
							payload: {
								teamRevisionId: "",
								pendingTeamDraftId: draft.id,
								criteria,
								...ext.cwd ? { cwd: ext.cwd } : {}
							}
						}).catch(() => {});
						try {
							window.localStorage.setItem(`teamStudio.draftContext.${draft.id}`, JSON.stringify({
								draftId: draft.id,
								cardId: task.id,
								title: task.title ?? "",
								description: task.description || task.prompt || "",
								criteria,
								cwd: ext.cwd ?? "",
								savedAt: Date.now()
							}));
						} catch {}
						try {
							window.localStorage.setItem("teamStudio.focusDraftId", draft.id);
						} catch {}
						try {
							window.dispatchEvent(new CustomEvent("team-studio:focus-draft", { detail: { draftId: draft.id } }));
						} catch {}
					}
					setNotice(t("bsTriageDraftWait"));
					openStudio?.();
				} catch (e) {
					setErr(String(e?.message ?? e));
				} finally {
					setCreatingDraft(false);
				}
			};
			const renderTriageCard = () => activeTriage && h("div", {
				"data-board-triage": activeTriage.verdict,
				style: {
					padding: "10px 12px",
					borderRadius: "10px",
					background: activeTriage.verdict === "match" ? "rgba(16,185,129,0.08)" : "rgba(245,158,11,0.10)",
					border: activeTriage.verdict === "match" ? "1px solid rgba(16,185,129,0.40)" : "1px solid rgba(245,158,11,0.45)",
					borderLeft: activeTriage.verdict === "match" ? "3px solid var(--ts-bs-ok, #10b981)" : "3px solid var(--ts-bs-warn, #d97706)",
					display: "flex",
					flexDirection: "column",
					gap: "7px"
				}
			}, h("div", { style: {
				display: "flex",
				justifyContent: "space-between",
				alignItems: "center",
				gap: "6px",
				flexWrap: "wrap"
			} }, h("div", { style: {
				display: "flex",
				alignItems: "center",
				gap: "6px",
				flexWrap: "wrap"
			} }, h("span", { style: PILL("rgba(37,99,235,0.12)", "var(--ts-bs-accent, #2563eb)", "1px solid rgba(37,99,235,0.34)") }, activeTriage.source === "ai" ? t("bsAiDispatcher") : t("bsAutoTriage")), h("span", { style: activeTriage.verdict === "match" ? PILL("rgba(16,185,129,0.16)", "var(--ts-bs-ok, #059669)", "1px solid rgba(16,185,129,0.40)") : PILL("rgba(245,158,11,0.18)", "var(--ts-bs-warn, #b45309)", "1px solid rgba(245,158,11,0.42)") }, activeTriage.verdict === "match" ? t("bsTriageMatchBadge") : t("bsTriageNeedCreateBadge"))), h("button", {
				type: "button",
				disabled: busy || triaging,
				style: BTN("secondary"),
				onClick: runDispatcherTriage
			}, t("bsTriageReevaluate"))), h("div", { style: { fontSize: "12.5px" } }, activeTriage.summary), Array.isArray(activeTriage.missingCapabilities) && activeTriage.missingCapabilities.length > 0 && h("div", { style: {
				fontSize: "12px",
				color: "var(--dsw-alias-label-secondary, inherit)"
			} }, activeTriage.missingCapabilities.join(" · ")), activeTriage.proposedTeam && h("div", null, h("button", {
				type: "button",
				disabled: busy || creatingDraft,
				style: BTN(activeTriage.verdict === "create_team" || teams.length === 0 ? "primary" : "secondary"),
				onClick: createDraftFromBoard
			}, creatingDraft ? t("bsTriageCreatingDraft") : t("bsTriageCreateDraft"))));
			const buildGitPayload = (overrideBranch) => {
				if (!gitEnabled) return null;
				const effectiveRepo = String(cwdInput || ext.git?.repoRoot || ext.cwd || "").trim();
				const effectiveBranch = overrideBranch !== void 0 ? String(overrideBranch).trim() : String(gitBranch ?? "").trim();
				const effectiveBase = String(gitBaseRef || gitInfo?.defaultBaseRef || "").trim();
				const effectiveCleanupCmd = String(gitCleanupCommand ?? "").trim();
				const parsedCleanupTimeout = Number.parseInt(String(gitCleanupTimeout ?? ""), 10);
				const effectiveCleanupTimeout = Number.isFinite(parsedCleanupTimeout) && parsedCleanupTimeout > 0 ? Math.max(5, Math.min(600, parsedCleanupTimeout)) : 120;
				return {
					enabled: true,
					...effectiveRepo ? { repoRoot: effectiveRepo } : {},
					...effectiveBase ? { baseRef: effectiveBase } : {},
					...effectiveBranch ? { branch: effectiveBranch } : {},
					autoCommit: gitAutoCommit,
					cleanupOnDone: gitCleanupOnDone,
					...effectiveCleanupCmd ? {
						cleanupCommand: effectiveCleanupCmd,
						cleanupTimeoutSeconds: effectiveCleanupTimeout
					} : {}
				};
			};
			const renderGitSettingsBlock = ({ markDirty = false } = {}) => h("div", {
				"data-ts-git-config": "true",
				style: {
					display: "flex",
					flexDirection: "column",
					gap: "8px",
					padding: "10px 12px",
					borderRadius: "9px",
					background: gitEnabled ? "rgba(16,185,129,0.06)" : "var(--dsw-alias-bg-layer-1, rgba(128,128,128,0.04))",
					border: gitEnabled ? "1px solid rgba(16,185,129,0.34)" : "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.20))"
				}
			}, h("div", { style: {
				display: "flex",
				justifyContent: "space-between",
				alignItems: "center",
				gap: "8px",
				flexWrap: "wrap"
			} }, h("label", { style: {
				display: "flex",
				alignItems: "center",
				gap: "7px",
				fontWeight: 600,
				fontSize: "12.5px",
				cursor: "pointer"
			} }, h("input", {
				type: "checkbox",
				"data-ts-git-enable": "true",
				checked: gitEnabled,
				onChange: (e) => {
					if (markDirty) setDirty(true);
					setGitEnabled(Boolean(e.target.checked));
				}
			}), `🌿 ${t("bsGitEnable")}`), gitEnabled && gitInfo?.isGitRepo && h("span", { style: PILL("rgba(16,185,129,0.14)", "var(--ts-bs-ok, #059669)", "1px solid rgba(16,185,129,0.34)") }, `✓ Git · ${gitInfo.currentBranch || gitInfo.defaultBaseRef || "HEAD"}`), gitEnabled && gitInfo && !gitInfo.isGitRepo && h("span", { style: PILL("rgba(220,38,38,0.12)", "var(--ts-bs-err, #dc2626)", "1px solid rgba(220,38,38,0.34)") }, `⚠ ${t("bsGitNotRepo")}`)), gitEnabled && h("div", { style: {
				display: "flex",
				flexDirection: "column",
				gap: "8px"
			} }, h("label", { style: {
				display: "flex",
				flexDirection: "column",
				gap: "4px",
				fontSize: "12px"
			} }, t("bsGitRepoRoot"), h("input", {
				type: "text",
				"data-ts-git-repo-input": "true",
				style: INPUT,
				value: cwdInput,
				placeholder: ext.cwd || "/path/to/repo or C:\\projects\\my-app",
				onChange: (e) => {
					if (markDirty) setDirty(true);
					setCwdInput(e.target.value);
				}
			})), h("div", { style: {
				display: "grid",
				gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))",
				gap: "8px"
			} }, h("label", { style: {
				display: "flex",
				flexDirection: "column",
				gap: "4px",
				fontSize: "12px"
			} }, t("bsGitBaseRef"), Array.isArray(gitInfo?.branches) && gitInfo.branches.length > 0 ? h("select", {
				"data-ts-git-base-select": "true",
				style: INPUT,
				value: gitBaseRef || gitInfo.defaultBaseRef || gitInfo.branches[0] || "",
				onChange: (e) => {
					if (markDirty) setDirty(true);
					setGitBaseRef(e.target.value);
				}
			}, ...gitInfo.branches.map((br) => h("option", {
				key: br,
				value: br
			}, br)), gitBaseRef && !gitInfo.branches.includes(gitBaseRef) && h("option", {
				key: "__custom_ref__",
				value: gitBaseRef
			}, gitBaseRef)) : h("input", {
				type: "text",
				"data-ts-git-base-input": "true",
				style: INPUT,
				value: gitBaseRef,
				placeholder: "main",
				onChange: (e) => {
					if (markDirty) setDirty(true);
					setGitBaseRef(e.target.value);
				}
			})), h("label", { style: {
				display: "flex",
				flexDirection: "column",
				gap: "4px",
				fontSize: "12px"
			} }, t("bsGitBranch"), h("input", {
				type: "text",
				"data-ts-git-branch-input": "true",
				style: INPUT,
				value: gitBranch,
				placeholder: t("bsGitBranchAuto"),
				onChange: (e) => {
					if (markDirty) setDirty(true);
					setGitBranch(e.target.value);
				}
			}))), h("div", { style: {
				display: "flex",
				flexWrap: "wrap",
				gap: "12px",
				fontSize: "12px"
			} }, h("label", { style: {
				display: "flex",
				gap: "6px",
				alignItems: "center"
			} }, h("input", {
				type: "checkbox",
				checked: gitAutoCommit,
				onChange: (e) => {
					if (markDirty) setDirty(true);
					setGitAutoCommit(Boolean(e.target.checked));
				}
			}), t("bsGitAutoCommit")), h("label", { style: {
				display: "flex",
				gap: "6px",
				alignItems: "center"
			} }, h("input", {
				type: "checkbox",
				checked: gitCleanupOnDone,
				onChange: (e) => {
					if (markDirty) setDirty(true);
					setGitCleanupOnDone(Boolean(e.target.checked));
				}
			}), t("bsGitCleanupDone"))), h("div", { style: {
				display: "flex",
				gap: "8px",
				alignItems: "flex-end",
				flexWrap: "wrap"
			} }, h("label", { style: {
				display: "grid",
				gap: "4px",
				fontSize: "12px",
				flex: "2 1 220px"
			} }, h("span", null, t("bsGitCleanupCommand")), h("input", {
				type: "text",
				value: gitCleanupCommand,
				placeholder: t("bsGitCleanupCmdPlaceholder"),
				spellCheck: false,
				autoComplete: "off",
				"data-bs-git-cleanup-command": "true",
				onChange: (e) => {
					if (markDirty) setDirty(true);
					setGitCleanupCommand(e.target.value);
				},
				style: {
					...INPUT,
					fontFamily: "ui-monospace, Consolas, monospace"
				}
			})), Boolean(String(gitCleanupCommand ?? "").trim()) && h("label", { style: {
				display: "grid",
				gap: "4px",
				fontSize: "12px",
				flex: "0 0 135px"
			} }, h("span", null, t("bsGitCleanupTimeout")), h("input", {
				type: "text",
				inputMode: "numeric",
				placeholder: "5–600",
				value: gitCleanupTimeout,
				"data-bs-git-cleanup-timeout": "true",
				onChange: (e) => {
					if (markDirty) setDirty(true);
					setGitCleanupTimeout(String(e.target.value ?? "").replace(/[^\d]/g, ""));
				},
				onBlur: () => {
					const num = Number.parseInt(String(gitCleanupTimeout ?? ""), 10);
					setGitCleanupTimeout(String(Number.isFinite(num) && num > 0 ? Math.max(5, Math.min(600, num)) : 120));
				},
				style: INPUT
			}))), h("span", { style: {
				fontSize: "11px",
				opacity: .72
			} }, t("bsGitCleanupHelp")), Boolean(String(gitCleanupCommand ?? "").trim()) && selectedTeam && selectedTeam.policyMode && selectedTeam.policyMode !== "trusted-exec" && h("div", {
				"data-bs-policy-warn": "true",
				style: {
					fontSize: "11.5px",
					padding: "6px 9px",
					borderRadius: "7px",
					background: "rgba(245,158,11,0.12)",
					border: "1px solid rgba(245,158,11,0.38)",
					color: "var(--ts-bs-warn, #d97706)"
				}
			}, t("bsTrustedExecPolicyWarn"))));
			const renderGitStatusCard = () => {
				const g = run.git;
				if (!g?.branch) return null;
				const mergePrompt = buildClientMergePrompt({
					title: task?.title ?? "",
					cardId: task?.id ?? "",
					git: g,
					summary: ext.summary ?? ""
				});
				const cleanupFailed = Boolean(g.cleanupResult && !g.cleanupResult.ok);
				return h("div", {
					"data-ts-git-status": g.branch,
					style: {
						display: "flex",
						flexDirection: "column",
						gap: "7px",
						padding: "10px 12px",
						borderRadius: "9px",
						background: cleanupFailed ? "rgba(245,158,11,0.09)" : "rgba(16,185,129,0.08)",
						border: cleanupFailed ? "1px solid rgba(245,158,11,0.42)" : "1px solid rgba(16,185,129,0.38)"
					}
				}, h("div", { style: {
					display: "flex",
					justifyContent: "space-between",
					alignItems: "center",
					gap: "8px",
					flexWrap: "wrap"
				} }, h("div", { style: {
					display: "flex",
					alignItems: "center",
					gap: "6px",
					flexWrap: "wrap"
				} }, h("strong", { style: { fontSize: "12.5px" } }, `🌿 ${g.branch}`), g.baseRef && h("span", { style: PILL() }, `← ${g.baseRef}`), Number.isInteger(g.commitsAhead) && h("span", { style: PILL("rgba(16,185,129,0.16)", "var(--ts-bs-ok, #059669)", "1px solid rgba(16,185,129,0.36)") }, `+${g.commitsAhead} ${t("bsCommitsShort")}`), Number.isInteger(g.changedFilesCount) && g.changedFilesCount > 0 && h("span", { style: PILL() }, `${g.changedFilesCount} ${t("bsFilesShort")}`), g.worktreeRemoved && h("span", { style: PILL() }, t("bsGitWtRemoved"))), h("div", { style: {
					display: "flex",
					gap: "6px",
					flexWrap: "wrap"
				} }, h("button", {
					type: "button",
					"data-ts-copy-merge": "true",
					style: BTN("secondary"),
					onClick: async () => {
						const ok = await copyTextToClipboard(mergePrompt);
						setNotice(ok ? t("bsGitCopiedMerge") : mergePrompt);
					}
				}, t("bsGitCopyMerge")), !run.active && !g.worktreeRemoved && h("button", {
					type: "button",
					"data-ts-cleanup-worktree": "true",
					disabled: busy,
					style: BTN("secondary"),
					onClick: () => sendAction("cleanup_worktree", {}, t("bsGitCleanedNotice"))
				}, t("bsGitCleanupBtn")))), !g.worktreeRemoved && g.worktreePath && h("code", { style: {
					fontSize: "11px",
					opacity: .78,
					wordBreak: "break-all"
				} }, g.worktreePath), g.cleanupResult && h("div", { style: {
					fontSize: "11.5px",
					...g.cleanupResult.ok ? TEXT_SUCCESS : TEXT_ERROR
				} }, h("span", null, g.cleanupResult.ok ? t("bsGitCleanupOk") : g.cleanupResult.timedOut ? `${t("bsGitCleanupFail")} (${t("bsTimeoutShort")})` : `${t("bsGitCleanupFail")} (exit ${g.cleanupResult.exitCode})`), g.cleanupResult.outputTail && h("details", { style: {
					marginTop: "4px",
					opacity: .9
				} }, h("summary", null, t("bsOutputSummary")), h("pre", { style: {
					margin: "4px 0 0",
					fontSize: "11px",
					whiteSpace: "pre-wrap",
					overflowWrap: "anywhere",
					maxHeight: "200px",
					overflow: "auto"
				} }, g.cleanupResult.outputTail))));
			};
			const readArtifact = async (art, forceRetry = false) => {
				if (!art?.relativePath) return;
				const cacheKey = artifactCacheKey(art);
				if (!forceRetry && openArtifact === cacheKey) {
					setOpenArtifact(null);
					return;
				}
				setOpenArtifact(cacheKey);
				const cached = artifactCache[cacheKey];
				if (!forceRetry && cached?.status === "ok") return;
				try {
					const res = await call("card_artifact_read", {
						cardId: task.id,
						cwd: ext.cwd,
						relativePath: art.relativePath
					});
					setArtifactCache((prev) => ({
						...prev,
						[cacheKey]: {
							status: "ok",
							content: res?.content ?? ""
						}
					}));
				} catch (e) {
					setArtifactCache((prev) => ({
						...prev,
						[cacheKey]: {
							status: "error",
							error: String(e?.message ?? e)
						}
					}));
				}
			};
			if (!ext.teamRevisionId) return h("section", {
				style: BOX,
				"data-ts-detail": "unattached"
			}, h("style", null, DRAFT2_BOARD_CSS), h("div", { style: {
				display: "flex",
				justifyContent: "space-between",
				alignItems: "center",
				gap: "8px",
				flexWrap: "wrap"
			} }, h("div", { style: {
				display: "flex",
				alignItems: "center",
				gap: "8px",
				flexWrap: "wrap"
			} }, h("strong", null, t("bsSectionTitle")), h("span", { style: PILL("rgba(37,99,235,0.12)", "var(--ts-bs-accent, #2563eb)", "1px solid rgba(37,99,235,0.34)") }, catalog?.version || "0.2.6")), typeof openStudio === "function" && h("button", {
				type: "button",
				style: BTN(false),
				onClick: openStudio
			}, t("bsOpenStudio"))), h("div", { style: {
				fontSize: "12px",
				color: "var(--dsw-alias-label-secondary, inherit)"
			} }, t("bsTriageRequiredHint")), (pendingDraftId || ext.pendingTeamDraftId) && h("div", {
				"data-ts-detail-pending-draft": pendingDraftId || ext.pendingTeamDraftId,
				style: {
					padding: "9px 11px",
					borderRadius: "8px",
					background: "rgba(245,158,11,0.10)",
					border: "1px solid rgba(245,158,11,0.38)",
					display: "flex",
					alignItems: "center",
					justifyContent: "space-between",
					gap: "8px",
					flexWrap: "wrap"
				}
			}, h("span", { style: { fontSize: "12.5px" } }, `⏳ ${t("bsTriageDraftWait")}`), typeof openStudio === "function" && h("button", {
				type: "button",
				style: BTN("secondary"),
				onClick: () => {
					const dId = pendingDraftId || ext.pendingTeamDraftId;
					if (dId) {
						try {
							window.localStorage.setItem("teamStudio.focusDraftId", dId);
						} catch {}
						try {
							window.dispatchEvent(new CustomEvent("team-studio:focus-draft", { detail: { draftId: dId } }));
						} catch {}
					}
					openStudio();
				}
			}, t("bsOpenStudio"))), h("div", { style: {
				display: "flex",
				gap: "8px",
				flexWrap: "wrap"
			} }, h("button", {
				type: "button",
				disabled: busy || triaging,
				style: BTN(activeTriage ? "secondary" : "primary"),
				onClick: runDispatcherTriage
			}, triaging ? t("bsTriageEvaluating") : t("bsTriageEvaluate"))), renderTriageCard(), teams.length === 0 ? h("div", { style: {
				padding: "10px",
				borderRadius: "8px",
				border: "1px dashed var(--dsw-alias-border-l2, rgba(128,128,128,0.3))",
				color: "var(--dsw-alias-label-secondary, inherit)"
			} }, t("bsNoTeams")) : h("div", { style: {
				display: "flex",
				flexDirection: "column",
				gap: "10px"
			} }, h("div", { style: {
				display: "grid",
				gridTemplateColumns: "repeat(auto-fit, minmax(190px, 1fr))",
				gap: "8px"
			} }, h("label", { style: {
				display: "flex",
				flexDirection: "column",
				gap: "4px",
				fontSize: "12px",
				color: "var(--dsw-alias-label-secondary, inherit)"
			} }, t("bsTeam"), h("select", {
				style: INPUT,
				value: teamId || teams[0]?.id || "",
				onChange: (e) => {
					const nextId = e.target.value;
					setTeamId(nextId);
					const tm = teams.find((x) => x.id === nextId);
					if (tm?.defaultPipelineId && (!ext.pipelineId || ext.pipelineId === "preset:quick") && !dirty) setPipelineId(tm.defaultPipelineId);
				}
			}, ...teams.map((tm) => h("option", {
				key: tm.id,
				value: tm.id
			}, `${tm.name} · v${tm.revision} · ${policyModeLabel(tm.policyMode, t)}`)))), h("label", { style: {
				display: "flex",
				flexDirection: "column",
				gap: "4px",
				fontSize: "12px",
				color: "var(--dsw-alias-label-secondary, inherit)"
			} }, t("bsPipeline"), h("select", {
				style: INPUT,
				value: pipelineId,
				onChange: (e) => setPipelineId(e.target.value)
			}, ...pipelines.map((p) => h("option", {
				key: p.id,
				value: p.id
			}, p.name))))), stages.length > 0 && h("div", { style: {
				display: "flex",
				alignItems: "center",
				gap: "6px",
				flexWrap: "wrap",
				padding: "7px 10px",
				borderRadius: "8px",
				background: "var(--dsw-alias-bg-layer-1, rgba(128,128,128,0.06))",
				border: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.18))"
			} }, ...stages.flatMap((st, idx) => {
				const pillEl = h("span", {
					key: st.id || idx,
					style: PILL("rgba(37,99,235,0.10)", "var(--dsw-alias-label-primary, inherit)", "1px solid rgba(37,99,235,0.28)")
				}, `${idx + 1}. ${st.title}${st.role ? ` (${st.role})` : ""}`);
				return idx > 0 ? [h("span", {
					key: `arrow-${idx}`,
					style: {
						opacity: .55,
						fontSize: "11px"
					}
				}, "→"), pillEl] : [pillEl];
			})), renderGitSettingsBlock({ markDirty: false }), h("div", null, h("button", {
				type: "button",
				disabled: busy || triaging || creatingDraft || !activeTriage || !(teamId || teams[0]?.id),
				style: BTN(activeTriage ? "primary" : "secondary"),
				onClick: () => sendAction("configure", {
					teamRevisionId: teamId || teams[0]?.id,
					pipelineId,
					criteria,
					policy,
					criteriaVisibility: "lead_only",
					autoStartOnTodo: true,
					memoryMode: "inject",
					requireTriage: false,
					...cwdInput.trim() ? { cwd: cwdInput.trim() } : {},
					git: buildGitPayload(),
					triage: {
						confirmedAt: Date.now(),
						signature: triageSignature,
						verdict: activeTriage.verdict,
						summary: activeTriage.summary,
						source: activeTriage.source
					}
				})
			}, t("bsTriageConfirmAttach")))), err && h("div", { style: TEXT_ERROR }, err), notice && h("div", { style: TEXT_SUCCESS }, notice));
			const phaseBadge = phaseBadgeText(run, t);
			const otherCards = allTasks.filter((item) => item.id !== task.id && !item.archivedAt);
			const toggleDep = (depId) => {
				setDirty(true);
				setDependsOn((prev) => prev.includes(depId) ? prev.filter((id) => id !== depId) : [...prev, depId]);
			};
			const resetDraft = () => {
				setTeamId(ext.teamRevisionId ?? teams[0]?.id ?? "");
				setPipelineId(ext.pipelineId || "preset:quick");
				setStageRoles(ext.stageRoles ?? {});
				setCriteria(ext.criteria ?? "");
				setCriteriaVisibility(ext.criteriaVisibility || "lead_only");
				setPolicy(ext.policy || "review");
				setMaxReworkRounds(ext.maxReworkRounds ?? 2);
				setAutoStartOnTodo(ext.autoStartOnTodo !== false);
				setMemoryMode(ext.memoryMode || "inject");
				setDependsOn(Array.isArray(ext.dependsOn) ? ext.dependsOn : []);
				setCwdInput(ext.git?.repoRoot || ext.cwd || "");
				setGitEnabled(Boolean(ext.git?.enabled));
				setGitBaseRef(ext.git?.baseRef || "");
				setGitBranch(ext.git?.branch || "");
				setGitAutoCommit(ext.git?.autoCommit !== false);
				setGitCleanupOnDone(ext.git?.cleanupOnDone !== false);
				setGitCleanupCommand(ext.git?.cleanupCommand || "");
				setGitCleanupTimeout(String(ext.git?.cleanupTimeoutSeconds ?? 120));
				setDirty(false);
			};
			const configPayload = {
				teamRevisionId: teamId,
				pipelineId,
				stageRoles,
				criteria,
				criteriaVisibility,
				policy,
				maxReworkRounds: Number(maxReworkRounds) || 0,
				autoStartOnTodo,
				memoryMode,
				dependsOn,
				...cwdInput.trim() ? { cwd: cwdInput.trim() } : {},
				git: buildGitPayload()
			};
			const stageEffectiveRole = (st) => {
				if (st.mode === "parallel" && Array.isArray(st.roles) && st.roles.length > 1) return st.roles.join(" + ");
				if (typeof stageRoles[st.id] === "string" && stageRoles[st.id]) return stageRoles[st.id];
				if (!selectedTeam) return st.role;
				return resolveRoleForStage(st.role, {
					roles: selectedTeam.roles ?? [],
					coordinator: { name: selectedTeam.coordinator }
				});
			};
			const showStandaloneSummary = Boolean(ext.summary) && run.phase !== "waiting_stage_approval" && !(run.phase === "waiting_review" || run.reviewPending);
			const coordModeId = selectedTeam?.coordinatorMode ?? "gatekeeper";
			const coordPresetMeta = COORDINATOR_MODE_PRESETS[coordModeId] ?? COORDINATOR_MODE_PRESETS.gatekeeper;
			const coordTitle = t("bsTeam") === "Команда" ? coordPresetMeta.titleRu : coordPresetMeta.titleEn || coordPresetMeta.titleRu;
			const coordPillLabel = `${coordModeId === "orchestrator" ? "🎯" : coordModeId === "none" ? "⚡" : "🛡"} ${coordTitle}`;
			const needsTriageBeforeStart = run.phase === "waiting_triage" || !ext.triage?.confirmedAt && runArtifacts.length === 0;
			const headerSessionId = run.activeSessionId || run.lastSessionId || "";
			const headerSessionRole = run.activeRole || run.lastSessionRole || "";
			const wipInfo = catalog.wip ?? {};
			const projectKey = resolveClientProjectKey({
				workspaceId: task.workspaceId ?? "",
				cwd: ext.cwd ?? "",
				catalog
			});
			const projectLimit = Number(projectKey && wipInfo.projectLimits?.[projectKey] || ext.cwd && wipInfo.projectLimits?.[`cwd:${normalizeCwdString(ext.cwd)}`] || task.workspaceId && wipInfo.projectLimits?.[`ws:${task.workspaceId}`] || 0);
			const activeProjectCount = Number((projectKey && wipInfo.activeByProject?.[projectKey]) ?? 0);
			const teamKey = selectedTeam?.draftId || selectedTeam?.id || ext.teamRevisionId || "";
			const teamWipLimit = Number(selectedTeam?.maxConcurrentTasks ?? 0);
			const activeTeamCount = Number((teamKey && wipInfo.activeByTeam?.[teamKey]) ?? 0);
			const runSessions = Array.isArray(run.sessions) ? run.sessions : [];
			const setProjectWip = async (nextLimitValue) => {
				if (!projectKey) return;
				const num = Number(nextLimitValue || 0);
				const cleanLimit = Number.isFinite(num) && num >= 1 ? Math.max(1, Math.min(32, Math.trunc(num))) : 0;
				await sendAction("set_project_wip", {
					projectKey,
					workspaceId: task.workspaceId ?? "",
					cwd: ext.cwd ?? "",
					limit: cleanLimit
				}, cleanLimit > 0 ? `${t("bsProjectWipLabel")}: ${cleanLimit}` : `${t("bsProjectWipLabel")}: ${t("bsWipUnlimited")}`);
			};
			return h("section", {
				style: BOX,
				"data-ts-detail": "configured"
			}, h("style", null, DRAFT2_BOARD_CSS), h("div", { style: {
				display: "flex",
				justifyContent: "space-between",
				alignItems: "center",
				flexWrap: "wrap",
				gap: "8px"
			} }, h("div", { style: {
				display: "flex",
				alignItems: "center",
				flexWrap: "wrap",
				gap: "6px"
			} }, h("strong", null, t("bsSectionTitle")), h("span", { style: PILL("rgba(99,102,241,0.16)") }, selectedTeam?.name ?? ext.teamRevisionId), h("span", { style: PILL("rgba(37,99,235,0.10)", "var(--ts-bs-accent, #2563eb)", "1px solid rgba(37,99,235,0.28)") }, coordPillLabel), h("span", { style: PILL() }, selectedPipeline.name), teamWipLimit > 0 && h("span", { style: PILL("rgba(99,102,241,0.10)") }, `${t("bsTeamWipLabel")}: ${activeTeamCount}/${teamWipLimit}`), projectKey && h("label", {
				style: {
					...PILL("var(--dsw-alias-bg-layer-2, rgba(128,128,128,0.10))"),
					gap: "4px",
					padding: "2px 6px 2px 8px"
				},
				title: ext.cwd || projectKey
			}, h("span", null, `${t("bsProjectWipLabel")}: ${activeProjectCount}/`), h("select", {
				"data-ts-project-wip": "true",
				disabled: busy,
				value: projectLimit > 0 ? String(projectLimit) : "0",
				onChange: (e) => {
					setProjectWip(e.target.value);
				},
				style: {
					border: 0,
					background: "transparent",
					color: "inherit",
					font: "inherit",
					fontWeight: 600,
					cursor: "pointer",
					padding: 0
				}
			}, h("option", { value: "0" }, "∞"), ...[
				1,
				2,
				3,
				4,
				5,
				6,
				8,
				10,
				16
			].map((n) => h("option", {
				key: n,
				value: String(n)
			}, String(n))))), ext.triage?.confirmedAt && h("span", { style: PILL("rgba(16,185,129,0.14)", "var(--ts-bs-ok, #059669)", "1px solid rgba(16,185,129,0.34)") }, t("bsTriageVerifiedPill")), phaseBadge && h("span", { style: PILL(phaseBadge.bg, "var(--dsw-alias-label-primary, inherit)", phaseBadge.border ?? "1px solid transparent") }, h("span", { style: {
				width: "6px",
				height: "6px",
				borderRadius: "50%",
				background: phaseBadge.dot,
				display: "inline-block"
			} }), phaseBadge.text), Number(run.totalUsedTokens ?? 0) > 0 && h("span", { style: PILL() }, `${run.totalUsedTokens} ${t("bsTokens")}`)), h("div", { style: {
				display: "flex",
				alignItems: "center",
				gap: "6px",
				flexWrap: "wrap"
			} }, headerSessionId && typeof openSession === "function" && h("button", {
				type: "button",
				"data-ts-header-open-session": headerSessionId,
				style: {
					...BTN("secondary"),
					display: "inline-flex",
					alignItems: "center",
					gap: "5px",
					borderColor: "rgba(59,130,246,0.42)",
					color: "var(--ts-bs-accent, #2563eb)"
				},
				onClick: () => openSession(headerSessionId)
			}, h(TerminalIcon, { size: 13 }), headerSessionRole ? `${t("bsOpenChat")}: ${headerSessionRole}` : t("bsOpenChat")), typeof openStudio === "function" && h("button", {
				type: "button",
				style: BTN("secondary"),
				onClick: openStudio
			}, t("bsOpenStudio")), h("button", {
				type: "button",
				"data-ts-clone-card": "true",
				disabled: busy,
				style: BTN("secondary"),
				onClick: async () => {
					setBusy(true);
					setErr("");
					setNotice("");
					try {
						const effectiveCloneCwd = cwdInput.trim() || ext.cwd || "";
						const created = await call("card_create", {
							title: task?.title ?? "",
							task: String(task?.prompt || task?.description || task?.title || "").trim(),
							criteria,
							...effectiveCloneCwd ? { cwd: effectiveCloneCwd } : {},
							...task?.workspaceId ? { workspaceId: task.workspaceId } : {},
							teamRevisionId: teamId || "",
							pipelineId,
							stageRoles,
							criteriaVisibility,
							policy,
							maxReworkRounds,
							memory: memoryMode,
							autoStartOnTodo: false,
							status: "backlog",
							...gitEnabled ? { git: buildGitPayload("") } : {}
						});
						setNotice(`${t("bsClonedNotice")} ${created?.title ?? ""}`.trim());
					} catch (e) {
						setErr(String(e?.message ?? e));
					} finally {
						setBusy(false);
					}
				}
			}, t("bsCloneCard")))), h("div", { style: {
				display: "grid",
				gridTemplateColumns: "repeat(auto-fit, minmax(135px, 1fr))",
				gap: "8px",
				padding: "8px",
				borderRadius: "10px",
				background: "var(--dsw-alias-bg-base, Canvas)",
				border: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.2))"
			} }, ...stages.map((st, idx) => {
				const checkFailedThisStage = Boolean(run.checkResult && run.checkResult.ok === false && (run.checkResult.stageId === st.id || Number(run.stageIndex ?? -1) === idx));
				const isCurrent = !checkFailedThisStage && (run.active || run.phase === "waiting_stage_approval" || run.phase === "waiting_answer" || run.phase === "waiting_approval" || run.phase === "lead_gate") && Number(run.stageIndex ?? -1) === idx;
				const isDone = run.phase === "done" || !checkFailedThisStage && (Boolean(run.reviewPending) ? idx <= Number(run.stageIndex ?? stages.length - 1) : Number(run.stageIndex ?? -1) > idx);
				const dotBg = checkFailedThisStage ? "var(--dsw-alias-state-error-primary, #dc2626)" : isDone ? "#10b981" : isCurrent ? "var(--dsw-alias-brand-primary, #3b82f6)" : "rgba(128,128,128,0.24)";
				const dotColor = checkFailedThisStage || isDone || isCurrent ? "#ffffff" : "var(--dsw-alias-label-secondary, inherit)";
				const cardBg = checkFailedThisStage ? "rgba(220,38,38,0.10)" : isDone ? "rgba(16,185,129,0.10)" : isCurrent ? "rgba(59,130,246,0.12)" : "var(--dsw-alias-bg-layer-1, rgba(128,128,128,0.04))";
				const cardBorder = checkFailedThisStage ? "1px solid rgba(220,38,38,0.42)" : isDone ? "1px solid rgba(16,185,129,0.35)" : isCurrent ? "1px solid var(--dsw-alias-brand-primary, rgba(59,130,246,0.45))" : "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.18))";
				const stageSessionMatch = isCurrent && run.activeSessionId || [...runSessions].reverse().find((s) => s.stageId === st.id || s.stageId === `${st.id}-gate`)?.sessionId || [...runArtifacts].reverse().find((a) => a.stageId === st.id)?.sessionId || "";
				return h("div", {
					key: st.id,
					style: {
						display: "flex",
						flexDirection: "column",
						gap: "4px",
						padding: "7px 9px",
						borderRadius: "8px",
						background: cardBg,
						border: cardBorder
					}
				}, h("div", { style: {
					display: "flex",
					alignItems: "center",
					gap: "6px",
					fontWeight: 600,
					fontSize: "12px"
				} }, h("span", { style: {
					width: "18px",
					height: "18px",
					borderRadius: "999px",
					display: "inline-flex",
					alignItems: "center",
					justifyContent: "center",
					fontSize: "11px",
					fontWeight: 700,
					background: dotBg,
					color: dotColor,
					flexShrink: 0
				} }, checkFailedThisStage ? "✗" : isDone ? "✓" : isCurrent ? "●" : String(idx + 1)), h("span", { style: {
					overflow: "hidden",
					textOverflow: "ellipsis",
					whiteSpace: "nowrap"
				} }, `${idx + 1}. ${st.title}`)), h("div", { style: {
					display: "flex",
					alignItems: "center",
					justifyContent: "space-between",
					gap: "4px",
					fontSize: "11px",
					color: "var(--dsw-alias-label-secondary, inherit)"
				} }, h("span", { style: {
					overflow: "hidden",
					textOverflow: "ellipsis",
					whiteSpace: "nowrap"
				} }, stageEffectiveRole(st)), stageSessionMatch && typeof openSession === "function" && h("button", {
					type: "button",
					"data-ts-stage-session": stageSessionMatch,
					title: "Открыть чат этапа",
					onClick: () => openSession(stageSessionMatch),
					style: {
						display: "inline-flex",
						alignItems: "center",
						gap: "3px",
						background: "none",
						border: 0,
						padding: 0,
						fontSize: "11px",
						fontWeight: 600,
						color: "var(--ts-bs-accent, #2563eb)",
						cursor: "pointer",
						flexShrink: 0
					}
				}, h(TerminalIcon, { size: 11 }), t("bsChatShort"))));
			}), policy === "review" && h("div", {
				key: "final-human-review",
				style: {
					display: "flex",
					flexDirection: "column",
					gap: "4px",
					padding: "7px 9px",
					borderRadius: "8px",
					background: run.phase === "done" ? "rgba(16,185,129,0.10)" : run.reviewPending ? "rgba(245,158,11,0.14)" : "var(--dsw-alias-bg-layer-1, rgba(128,128,128,0.04))",
					border: run.phase === "done" ? "1px solid rgba(16,185,129,0.35)" : run.reviewPending ? "1px solid rgba(245,158,11,0.45)" : "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.18))"
				}
			}, h("div", { style: {
				display: "flex",
				alignItems: "center",
				gap: "6px",
				fontWeight: 600,
				fontSize: "12px"
			} }, h("span", { style: {
				width: "18px",
				height: "18px",
				borderRadius: "999px",
				display: "inline-flex",
				alignItems: "center",
				justifyContent: "center",
				fontSize: "11px",
				fontWeight: 700,
				background: run.phase === "done" ? "#10b981" : run.reviewPending ? "#f59e0b" : "rgba(128,128,128,0.24)",
				color: run.phase === "done" || run.reviewPending ? "#ffffff" : "inherit",
				flexShrink: 0
			} }, run.phase === "done" ? "✓" : run.reviewPending ? "!" : String(stages.length + 1)), h("span", null, `${stages.length + 1}. ${t("bsFinalStepReview")}`)), h("div", { style: {
				fontSize: "11px",
				color: "var(--dsw-alias-label-secondary, inherit)"
			} }, t("bsFinalStepHuman")))), dirty && h("div", { style: {
				display: "flex",
				justifyContent: "space-between",
				alignItems: "center",
				flexWrap: "wrap",
				gap: "8px",
				padding: "8px 10px",
				borderRadius: "8px",
				background: "rgba(217,119,6,0.12)",
				border: "1px solid rgba(217,119,6,0.35)"
			} }, h("strong", { style: { fontSize: "12px" } }, t("bsUnsavedHint")), h("div", { style: {
				display: "flex",
				gap: "6px",
				flexWrap: "wrap"
			} }, h("button", {
				type: "button",
				disabled: busy,
				style: BTN("secondary"),
				onClick: resetDraft
			}, t("bsResetChanges")), h("button", {
				type: "button",
				disabled: busy,
				style: BTN("primary"),
				onClick: () => sendAction("configure", configPayload, t("bsSaved"))
			}, t("bsSaveSettings")))), run.phase === "blocked_by_dependencies" && Array.isArray(run.blockedBy) && run.blockedBy.length > 0 && h("div", { style: {
				padding: "10px",
				borderRadius: "8px",
				background: "rgba(217,119,6,0.12)",
				border: "1px solid rgba(217,119,6,0.3)"
			} }, h("strong", null, t("bsBlockedBy")), h("ul", { style: {
				margin: "6px 0 0 18px",
				padding: 0
			} }, ...run.blockedBy.map((b) => h("li", { key: b.id }, `${b.title} (${cardStatusLabel(b.status, t)})`)))), (run.active || run.phase === "waiting_answer" || run.phase === "waiting_approval" || run.phase === "lead_gate") && h("div", { style: {
				display: "flex",
				flexWrap: "wrap",
				gap: "8px",
				alignItems: "center"
			} }, run.activeSessionId && typeof openSession === "function" && h("button", {
				type: "button",
				style: {
					...BTN("secondary"),
					display: "inline-flex",
					alignItems: "center",
					gap: "5px"
				},
				onClick: () => openSession(run.activeSessionId)
			}, h(TerminalIcon, { size: 13 }), t("bsOpenSession")), h("button", {
				type: "button",
				disabled: busy,
				style: BTN("danger"),
				onClick: () => sendAction("stop", {})
			}, t("bsStopPipeline"))), run.phase === "queued_wip" && (() => {
				const isCwdConflict = run.wipKind === "cwd_conflict";
				return h("div", {
					"data-ts-wip-queued": "true",
					"data-ts-wip-kind": isCwdConflict ? "cwd_conflict" : run.wipKind || "wip",
					style: {
						display: "flex",
						flexDirection: "column",
						gap: "6px",
						padding: "10px 12px",
						borderRadius: "9px",
						background: "rgba(107,114,128,0.12)",
						border: "1px solid rgba(107,114,128,0.36)"
					}
				}, h("strong", null, run.wipReason || t("bsWipQueuedTitle")), h("div", { style: {
					fontSize: "12px",
					color: "var(--dsw-alias-label-secondary, inherit)"
				} }, isCwdConflict ? t("bsWipCwdConflictHint") : t("bsWipQueuedHint")), !isCwdConflict && h("div", null, h("button", {
					type: "button",
					disabled: busy,
					style: BTN("secondary"),
					onClick: () => sendAction("start", { force: true })
				}, t("bsWipForceStart"))));
			})(), run.phase === "waiting_approval" && h("div", {
				"data-ts-waiting-approval": "true",
				style: {
					display: "flex",
					flexDirection: "column",
					gap: "8px",
					padding: "11px 13px",
					borderRadius: "9px",
					background: "rgba(217,119,6,0.14)",
					border: "1px solid rgba(217,119,6,0.48)"
				}
			}, h("strong", null, `⚠ ${t("bsApprovalTitle")}${run.waitingDetail?.tool ? ` · ${run.waitingDetail.tool}` : ""}`), run.waitingDetail?.reason && h("div", { style: { fontSize: "12px" } }, run.waitingDetail.reason), h("div", { style: {
				fontSize: "12px",
				color: "var(--dsw-alias-label-secondary, inherit)"
			} }, t("bsApprovalHint")), (run.activeSessionId || run.lastSessionId) && typeof openSession === "function" && h("div", null, h("button", {
				type: "button",
				style: {
					...BTN("primary"),
					display: "inline-flex",
					alignItems: "center",
					gap: "6px"
				},
				onClick: () => openSession(run.activeSessionId || run.lastSessionId)
			}, h(TerminalIcon, { size: 13 }), t("bsApprovalJumpBtn")))), run.phase === "waiting_answer" && h("div", { style: {
				display: "flex",
				flexDirection: "column",
				gap: "6px",
				padding: "10px",
				borderRadius: "8px",
				background: "rgba(217,119,6,0.12)",
				border: "1px solid rgba(217,119,6,0.3)"
			} }, h("strong", null, t("bsWaitingAnswer")), run.waitingDetail?.question && h("div", { style: { fontSize: "12px" } }, run.waitingDetail.question), h("input", {
				type: "text",
				style: INPUT,
				value: answerText,
				placeholder: t("bsAnswerPlaceholder"),
				onChange: (e) => setAnswerText(e.target.value)
			}), h("div", { style: {
				display: "flex",
				gap: "8px"
			} }, h("button", {
				type: "button",
				disabled: busy || !answerText.trim(),
				style: BTN("primary"),
				onClick: async () => {
					const textToSend = answerText.trim();
					if (!textToSend) return;
					if (await sendAction("answer", {
						text: textToSend,
						sessionId: run.activeSessionId
					})) setAnswerText("");
				}
			}, t("bsSendAnswer")))), run.phase === "waiting_stage_approval" && h("div", { style: {
				display: "flex",
				flexDirection: "column",
				gap: "8px",
				padding: "10px",
				borderRadius: "8px",
				background: "rgba(217,119,6,0.12)",
				border: "1px solid rgba(217,119,6,0.3)"
			} }, h("strong", null, `${t("bsStageApprovalTitle")}: ${run.stageTitle || run.pendingStageId || ""}`), ext.summary && h("div", { style: {
				whiteSpace: "pre-wrap",
				maxHeight: "160px",
				overflow: "auto",
				padding: "8px",
				borderRadius: "6px",
				background: "var(--dsw-alias-bg-base, Canvas)",
				border: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.2))"
			} }, ext.summary), h("input", {
				type: "text",
				style: INPUT,
				value: stageNote,
				placeholder: t("bsApproveStageNote"),
				onChange: (e) => setStageNote(e.target.value)
			}), h("div", { style: {
				display: "flex",
				gap: "8px",
				flexWrap: "wrap"
			} }, h("button", {
				type: "button",
				disabled: busy,
				style: BTN("primary"),
				onClick: () => sendAction("approve_stage", { note: stageNote.trim() })
			}, t("bsApproveStage")), h("button", {
				type: "button",
				disabled: busy,
				style: BTN("secondary"),
				onClick: () => sendAction("rework", {
					instructions: stageNote.trim() || "Доработать текущий этап",
					fromStageId: run.stageId
				})
			}, t("bsReworkBtn")))), (run.phase === "waiting_review" || run.reviewPending) && (() => {
				const reviewCheckFailed = Boolean(run.checkResult && run.checkResult.ok === false);
				return h("div", { style: {
					display: "flex",
					flexDirection: "column",
					gap: "9px",
					padding: "12px 14px",
					borderRadius: "10px",
					background: reviewCheckFailed ? "linear-gradient(135deg, rgba(220,38,38,0.12), rgba(245,158,11,0.10))" : "linear-gradient(135deg, rgba(16,185,129,0.12), rgba(59,130,246,0.10))",
					border: reviewCheckFailed ? "1px solid rgba(220,38,38,0.45)" : "1px solid rgba(16,185,129,0.42)"
				} }, h("div", { style: {
					display: "flex",
					justifyContent: "space-between",
					alignItems: "center",
					flexWrap: "wrap",
					gap: "8px"
				} }, h("strong", null, `${t("bsResultTitle")} · ${t("bsWaitingReviewTitle")}`), run.checkResult && h("span", { style: PILL(run.checkResult.ok ? "rgba(16,185,129,0.18)" : "rgba(220,38,38,0.18)", run.checkResult.ok ? "var(--dsw-alias-state-success-primary, #10b981)" : "var(--dsw-alias-state-error-primary, #dc2626)", run.checkResult.ok ? "1px solid rgba(16,185,129,0.42)" : "1px solid rgba(220,38,38,0.42)") }, run.checkResult.ok ? t("bsCheckPassBadge") : run.checkResult.timedOut ? `${t("bsCheckFailBadge")} (${t("bsTimeoutShort")})` : `${t("bsCheckFailBadge")} (exit ${run.checkResult.exitCode})`), run.leadVerdict && h("span", { style: PILL(run.leadVerdict.decision === "accept" ? "rgba(16,185,129,0.18)" : "rgba(245,158,11,0.18)", run.leadVerdict.decision === "accept" ? "var(--dsw-alias-state-success-primary, #10b981)" : "var(--ts-bs-warn, #d97706)", run.leadVerdict.decision === "accept" ? "1px solid rgba(16,185,129,0.42)" : "1px solid rgba(245,158,11,0.42)") }, `${t("bsVerdictTitle")}: ${run.leadVerdict.decision === "accept" ? t("bsVerdictAccept") : t("bsVerdictRework")}${run.leadVerdict.reason ? ` — ${run.leadVerdict.reason}` : ""}`)), reviewCheckFailed && h("div", { style: {
					fontSize: "12px",
					...TEXT_ERROR
				} }, t("bsAcceptAnywayWarn")), ext.summary && h("pre", { style: {
					margin: 0,
					whiteSpace: "pre-wrap",
					overflowWrap: "anywhere",
					maxHeight: "190px",
					overflow: "auto",
					fontSize: "12px",
					padding: "9px 10px",
					borderRadius: "7px",
					background: "var(--dsw-alias-bg-base, Canvas)",
					border: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.2))"
				} }, ext.summary), h("textarea", {
					rows: 2,
					style: INPUT,
					value: reworkText,
					placeholder: t("bsReworkReason"),
					onChange: (e) => setReworkText(e.target.value)
				}), h("div", { style: {
					display: "flex",
					justifyContent: "space-between",
					gap: "8px",
					flexWrap: "wrap",
					alignItems: "center"
				} }, h("div", { style: {
					display: "flex",
					gap: "8px",
					flexWrap: "wrap",
					alignItems: "center"
				} }, h("button", {
					type: "button",
					disabled: busy,
					style: reviewCheckFailed ? BTN("secondary") : {
						...BTN("primary"),
						background: "#16a34a",
						borderColor: "#16a34a"
					},
					onClick: () => sendAction("accept", {})
				}, t("bsAcceptDone")), h("select", {
					style: {
						...INPUT,
						width: "auto"
					},
					value: reworkStageId,
					onChange: (e) => setReworkStageId(e.target.value)
				}, h("option", { value: "" }, t("bsAutoReworkStage")), ...stages.map((st, idx) => h("option", {
					key: st.id,
					value: st.id
				}, `#${idx + 1} ${st.title}`))), h("button", {
					type: "button",
					disabled: busy,
					style: reviewCheckFailed ? BTN("primary") : {
						...BTN("secondary"),
						borderColor: "rgba(245,158,11,0.45)",
						color: "var(--ts-bs-warn, #d97706)"
					},
					onClick: () => sendAction("rework", {
						instructions: reworkText.trim() || "Доработать по замечаниям",
						...reworkStageId ? { fromStageId: reworkStageId } : {}
					})
				}, t("bsReworkBtn"))), h("span", { style: {
					fontSize: "12px",
					color: "var(--dsw-alias-label-secondary, inherit)"
				} }, `${t("bsRoundCounter")}: ${run.reworkRound ?? 0} / ${maxReworkRounds}`)));
			})(), !run.active && !run.reviewPending && run.phase !== "waiting_stage_approval" && h("div", { style: {
				display: "flex",
				flexDirection: "column",
				gap: "8px"
			} }, renderTriageCard(), needsTriageBeforeStart ? h("div", { style: {
				display: "flex",
				gap: "8px",
				alignItems: "center",
				flexWrap: "wrap"
			} }, h("button", {
				type: "button",
				disabled: busy || triaging,
				style: BTN(activeTriage ? "secondary" : "primary"),
				onClick: runDispatcherTriage
			}, triaging ? t("bsTriageEvaluating") : t("bsTriageEvaluate")), h("button", {
				type: "button",
				disabled: busy || triaging || creatingDraft || !activeTriage,
				style: BTN(activeTriage ? "primary" : "secondary"),
				onClick: async () => {
					const triageMeta = {
						confirmedAt: Date.now(),
						signature: triageSignature,
						verdict: activeTriage.verdict,
						summary: activeTriage.summary,
						source: activeTriage.source
					};
					if (dirty) {
						if (!await sendAction("configure", {
							...configPayload,
							triage: triageMeta,
							requireTriage: false
						})) return;
					}
					await sendAction("start", { triage: triageMeta });
				}
			}, t("bsTriageConfirmStart"))) : h("div", { style: {
				display: "flex",
				gap: "8px",
				alignItems: "center",
				flexWrap: "wrap"
			} }, h("button", {
				type: "button",
				disabled: busy,
				style: BTN("primary"),
				onClick: async () => {
					if (dirty) {
						if (!await sendAction("configure", configPayload)) return;
					}
					await sendAction("start", {});
				}
			}, t("bsStartPipeline")), h("button", {
				type: "button",
				disabled: busy || triaging,
				style: BTN("secondary"),
				onClick: runDispatcherTriage
			}, triaging ? t("bsTriageEvaluating") : t("bsTriageReevaluate")))), renderGitStatusCard(), showStandaloneSummary && h("div", { style: {
				display: "flex",
				flexDirection: "column",
				gap: "6px",
				padding: "10px",
				borderRadius: "8px",
				background: "var(--dsw-alias-bg-base, Canvas)",
				border: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.22))"
			} }, h("strong", { style: { fontSize: "12px" } }, t("bsResultTitle")), h("pre", { style: {
				margin: 0,
				whiteSpace: "pre-wrap",
				maxHeight: "200px",
				overflow: "auto",
				fontSize: "12px",
				fontFamily: "inherit"
			} }, ext.summary)), runArtifacts.length > 0 && h("details", { open: run.phase === "done" || Boolean(run.reviewPending) }, h("summary", { style: {
				cursor: "pointer",
				fontWeight: 500
			} }, `${t("bsArtifacts")} (${runArtifacts.length})`), h("div", { style: {
				display: "flex",
				flexDirection: "column",
				gap: "8px",
				marginTop: "8px"
			} }, h("div", { style: {
				display: "flex",
				flexWrap: "wrap",
				gap: "6px"
			} }, ...runArtifacts.map((art, idx) => {
				const isActive = idx === activeArtIdx;
				return h("button", {
					key: `${art.relativePath}-${idx}`,
					type: "button",
					onClick: () => {
						setSelectedArtIdx(idx);
						const cacheKey = artifactCacheKey(art);
						if (art.relativePath && art.persisted !== false && artifactCache[cacheKey] === void 0) readArtifact(art);
					},
					style: {
						padding: "4px 10px",
						borderRadius: "7px",
						fontSize: "12px",
						fontWeight: isActive ? 600 : 500,
						cursor: "pointer",
						border: isActive ? "1px solid var(--dsw-alias-brand-primary, #3b82f6)" : "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.22))",
						background: isActive ? "rgba(59,130,246,0.14)" : "var(--dsw-alias-bg-base, Canvas)",
						color: "var(--dsw-alias-label-primary, inherit)"
					}
				}, `${idx + 1}. ${art.stageTitle || art.stageId}${art.persisted === false ? " ⚠" : ""}`);
			})), activeArt && (() => {
				const activeCacheKey = artifactCacheKey(activeArt);
				const activeCached = artifactCache[activeCacheKey];
				return h("div", { style: {
					padding: "8px 10px",
					borderRadius: "8px",
					background: "var(--dsw-alias-bg-base, Canvas)",
					border: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.22))",
					display: "flex",
					flexDirection: "column",
					gap: "6px"
				} }, h("div", { style: {
					display: "flex",
					justifyContent: "space-between",
					alignItems: "center",
					gap: "6px",
					flexWrap: "wrap"
				} }, h("div", { style: {
					display: "flex",
					alignItems: "center",
					gap: "6px",
					flexWrap: "wrap"
				} }, h("strong", { style: { fontSize: "12px" } }, `${activeArt.stageTitle || activeArt.stageId} · ${activeArt.role} · r${activeArt.round}`), activeArt.persisted === false && h("span", {
					className: "badge badge-warn",
					"data-ts-artifact-unpersisted": activeArt.relativePath
				}, t("bsArtifactNotPersisted"))), h("div", { style: {
					display: "flex",
					gap: "6px",
					alignItems: "center",
					flexWrap: "wrap"
				} }, activeArt.sessionId && typeof openSession === "function" && h("button", {
					type: "button",
					"data-ts-artifact-session": activeArt.sessionId,
					style: {
						...BTN("secondary"),
						display: "inline-flex",
						alignItems: "center",
						gap: "4px"
					},
					onClick: () => openSession(activeArt.sessionId)
				}, h(TerminalIcon, { size: 12 }), t("bsOpenStageChat")), activeCached?.status === "error" ? h("button", {
					type: "button",
					"data-ts-artifact-retry": activeArt.relativePath,
					style: BTN("secondary"),
					onClick: () => void readArtifact(activeArt, true)
				}, t("bsRetryRead")) : h("button", {
					type: "button",
					style: BTN("secondary"),
					onClick: () => void readArtifact(activeArt)
				}, openArtifact === activeCacheKey || activeCached?.status === "ok" ? t("bsHideFull") : t("bsReadFull")))), activeArt.persisted === false && activeArt.writeError && h("div", {
					style: {
						fontSize: "11px",
						color: "var(--dsw-alias-status-danger, #dc2626)"
					},
					"data-ts-artifact-write-error": activeArt.relativePath
				}, activeArt.writeError), activeCached?.status === "error" ? h("div", {
					style: {
						fontSize: "12px",
						color: "var(--dsw-alias-status-danger, #dc2626)"
					},
					"data-ts-artifact-read-error": activeArt.relativePath
				}, activeCached.error) : h("pre", { style: {
					margin: 0,
					whiteSpace: "pre-wrap",
					maxHeight: "240px",
					overflow: "auto",
					fontSize: "12px",
					fontFamily: "ui-monospace, Consolas, monospace"
				} }, activeCached?.status === "ok" ? activeCached.content : activeArt.summary ?? "…"));
			})())), Array.isArray(run.consultations) && run.consultations.length > 0 && h("details", null, h("summary", { style: {
				cursor: "pointer",
				fontWeight: 500,
				display: "flex",
				alignItems: "center",
				justifyContent: "space-between",
				gap: "8px",
				flexWrap: "wrap"
			} }, h("span", null, `${t("bsConsults")} (${run.consultations.length}): ${run.consultations[run.consultations.length - 1].fromRole} → ${run.consultations[run.consultations.length - 1].toRole} — ${String(run.consultations[run.consultations.length - 1].question || "").slice(0, 70)}`), h("span", { style: PILL("rgba(16,185,129,0.16)", "var(--ts-bs-ok, #059669)", "1px solid rgba(16,185,129,0.35)") }, t("bsAnswerReady"))), h("div", { style: {
				display: "flex",
				flexDirection: "column",
				gap: "6px",
				marginTop: "6px"
			} }, ...run.consultations.map((c, idx) => h("div", {
				key: idx,
				style: {
					padding: "8px 10px",
					borderRadius: "8px",
					background: "var(--dsw-alias-bg-base, Canvas)",
					border: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.22))",
					fontSize: "12px"
				}
			}, h("strong", null, `${c.fromRole} → ${c.toRole}: `), h("span", null, c.question), h("div", { style: {
				color: "var(--dsw-alias-label-secondary, inherit)",
				marginTop: "4px"
			} }, c.answerSummary))))), h("details", {
				open: configOpen,
				onToggle: (e) => setConfigOpen(Boolean(e.currentTarget?.open))
			}, h("summary", { style: {
				cursor: "pointer",
				fontWeight: 500
			} }, `${t("bsConfigToggle")} — ${selectedTeam?.name ?? ""} · ${selectedPipeline.name} · ${policy === "auto" ? t("bsPolicyAuto") : t("bsPolicyReview")}${gitEnabled ? " · 🌿 worktree" : ""}${dependsOn.length ? ` · 🔗 ${dependsOn.length}` : ""}`), h("div", { style: {
				display: "flex",
				flexDirection: "column",
				gap: "10px",
				marginTop: "10px"
			} }, renderGitSettingsBlock({ markDirty: true }), h("div", { style: {
				display: "grid",
				gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))",
				gap: "8px"
			} }, h("label", { style: {
				display: "flex",
				flexDirection: "column",
				gap: "4px",
				minWidth: 0
			} }, t("bsTeam"), h("select", {
				style: INPUT,
				value: teamId,
				onChange: (e) => {
					const nextId = e.target.value;
					setDirty(true);
					setTeamId(nextId);
					const tm = teams.find((x) => x.id === nextId);
					if (tm?.defaultPipelineId && (!ext.pipelineId || ext.pipelineId === "preset:quick")) setPipelineId(tm.defaultPipelineId);
				}
			}, ...teams.map((tm) => h("option", {
				key: tm.id,
				value: tm.id
			}, `${tm.name} · v${tm.revision}`)))), h("label", { style: {
				display: "flex",
				flexDirection: "column",
				gap: "4px"
			} }, t("bsPipeline"), h("select", {
				style: INPUT,
				value: pipelineId,
				onChange: (e) => {
					setDirty(true);
					setPipelineId(e.target.value);
				}
			}, ...pipelines.map((p) => h("option", {
				key: p.id,
				value: p.id
			}, p.name))))), h("div", { style: {
				display: "flex",
				flexDirection: "column",
				gap: "6px"
			} }, h("span", { style: { fontWeight: 500 } }, t("bsRoleMapping")), ...stages.map((st, idx) => {
				const resolvedDefault = selectedTeam ? resolveRoleForStage(st.role, {
					roles: selectedTeam.roles ?? [],
					coordinator: { name: selectedTeam.coordinator }
				}) : st.role;
				const currentOverride = typeof stageRoles[st.id] === "string" ? stageRoles[st.id] : "";
				return h("div", {
					key: st.id,
					style: {
						display: "grid",
						gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))",
						gap: "8px",
						alignItems: "center"
					}
				}, h("div", { style: {
					display: "flex",
					alignItems: "center",
					gap: "6px",
					flexWrap: "wrap"
				} }, h("span", null, `${idx + 1}. ${st.title}`), st.readOnly && h("span", { style: PILL() }, t("bsBadgeReadOnly")), st.gate === "lead" && h("span", { style: PILL() }, t("bsBadgeGateLead")), st.gate === "human" && h("span", { style: PILL() }, t("bsBadgeGateHuman"))), h("select", {
					style: INPUT,
					value: currentOverride,
					onChange: (e) => {
						const val = e.target.value;
						setDirty(true);
						setStageRoles((prev) => {
							const next = { ...prev };
							if (!val) delete next[st.id];
							else next[st.id] = val;
							return next;
						});
					}
				}, h("option", { value: "" }, `${t("bsDefaultRole")} (${resolvedDefault})`), ...availableTeamRoles.map((roleName) => h("option", {
					key: roleName,
					value: roleName
				}, roleName))));
			})), h("label", { style: {
				display: "flex",
				flexDirection: "column",
				gap: "4px"
			} }, t("bsCriteria"), h("textarea", {
				rows: 3,
				style: INPUT,
				value: criteria,
				onChange: (e) => {
					setDirty(true);
					setCriteria(e.target.value);
				}
			})), h("div", { style: {
				display: "grid",
				gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))",
				gap: "8px"
			} }, h("label", { style: {
				display: "flex",
				flexDirection: "column",
				gap: "4px",
				minWidth: 0
			} }, t("bsCriteriaVis"), h("select", {
				style: INPUT,
				value: criteriaVisibility,
				onChange: (e) => {
					setDirty(true);
					setCriteriaVisibility(e.target.value);
				}
			}, h("option", { value: "lead_only" }, t("bsVisLeadOnly")), h("option", { value: "all" }, t("bsVisAll")))), h("label", { style: {
				display: "flex",
				flexDirection: "column",
				gap: "4px"
			} }, t("bsPolicy"), h("select", {
				style: INPUT,
				value: policy,
				onChange: (e) => {
					setDirty(true);
					setPolicy(e.target.value);
				}
			}, h("option", { value: "review" }, t("bsPolicyReview")), h("option", { value: "auto" }, t("bsPolicyAuto")))), h("label", { style: {
				display: "flex",
				flexDirection: "column",
				gap: "4px"
			} }, t("bsMaxRework"), h("input", {
				type: "number",
				min: 0,
				max: 5,
				style: INPUT,
				value: maxReworkRounds,
				onChange: (e) => {
					setDirty(true);
					setMaxReworkRounds(Number(e.target.value) || 0);
				}
			}))), h("div", { style: {
				display: "flex",
				flexWrap: "wrap",
				gap: "12px"
			} }, h("label", { style: {
				display: "flex",
				gap: "6px",
				alignItems: "center"
			} }, h("input", {
				type: "checkbox",
				checked: autoStartOnTodo,
				onChange: (e) => {
					setDirty(true);
					setAutoStartOnTodo(Boolean(e.target.checked));
				}
			}), t("bsAutoStart")), h("label", { style: {
				display: "flex",
				gap: "6px",
				alignItems: "center"
			} }, h("input", {
				type: "checkbox",
				checked: memoryMode !== "off",
				onChange: (e) => {
					setDirty(true);
					setMemoryMode(e.target.checked ? "inject" : "off");
				}
			}), t("bsMemory"))), h("div", { style: {
				display: "flex",
				flexDirection: "column",
				gap: "4px"
			} }, h("span", { style: { fontWeight: 500 } }, t("bsDependsOn")), otherCards.length === 0 ? h("span", { style: { opacity: .72 } }, t("bsNoOtherCards")) : h("div", { style: {
				display: "flex",
				flexDirection: "column",
				gap: "4px",
				maxHeight: "110px",
				overflow: "auto",
				padding: "6px",
				border: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.22))",
				borderRadius: "6px",
				background: "var(--dsw-alias-bg-base, Canvas)"
			} }, ...otherCards.map((other) => h("label", {
				key: other.id,
				style: {
					display: "flex",
					alignItems: "center",
					gap: "6px"
				}
			}, h("input", {
				type: "checkbox",
				checked: dependsOn.includes(other.id),
				onChange: () => toggleDep(other.id)
			}), h("span", null, `${other.title} · ${cardStatusLabel(other.status, t)}`))))), h("div", { style: {
				display: "flex",
				gap: "8px",
				flexWrap: "wrap"
			} }, h("button", {
				type: "button",
				disabled: busy,
				style: BTN("primary"),
				onClick: () => sendAction("configure", configPayload, t("bsSaved"))
			}, t("bsSaveSettings")), dirty && h("button", {
				type: "button",
				disabled: busy,
				style: BTN("secondary"),
				onClick: resetDraft
			}, t("bsResetChanges"))))), run.error && h("div", { style: TEXT_ERROR }, run.error), err && h("div", { style: TEXT_ERROR }, err), notice && h("div", { style: TEXT_SUCCESS }, notice));
		}
		function SettingsSection({ dispatch }) {
			const snap = useBoardSnapshot();
			const catalog = snap?.extensions?.["team-studio"] ?? {};
			const wipInfo = catalog.wip ?? {};
			const projectLimits = wipInfo.projectLimits ?? {};
			const activeByProject = wipInfo.activeByProject ?? {};
			const wsKeys = wipInfo.workspaceProjectKeys ?? {};
			const [busyKey, setBusyKey] = React.useState("");
			const projectMap = /* @__PURE__ */ new Map();
			for (const card of snap?.tasks ?? []) {
				const cardExt = card?.integrations?.["team-studio"] ?? {};
				const key = resolveClientProjectKey({
					workspaceId: card.workspaceId ?? "",
					cwd: cardExt.cwd ?? "",
					catalog
				});
				if (!key) continue;
				if (!projectMap.has(key)) {
					const displayCwd = cardExt.cwd || (key.startsWith("cwd:") ? key.slice(4) : key);
					const label = displayCwd.split(/[\\/]/).filter(Boolean).at(-1) || displayCwd;
					projectMap.set(key, {
						key,
						label,
						fullPath: displayCwd,
						workspaceId: card.workspaceId ?? "",
						cwd: cardExt.cwd ?? ""
					});
				}
			}
			for (const [key] of Object.entries(projectLimits)) if (!projectMap.has(key)) {
				const display = key.startsWith("cwd:") ? key.slice(4) : key.startsWith("ws:") ? key.slice(3) : key;
				const label = display.split(/[\\/]/).filter(Boolean).at(-1) || display;
				const matchedWs = Object.entries(wsKeys).find(([, v]) => v === key)?.[0] ?? "";
				projectMap.set(key, {
					key,
					label,
					fullPath: display,
					workspaceId: matchedWs,
					cwd: ""
				});
			}
			const projects = [...projectMap.values()];
			const updateLimit = async (proj, val) => {
				if (typeof dispatch !== "function") return;
				setBusyKey(proj.key);
				try {
					const num = Number(val || 0);
					const limit = Number.isFinite(num) && num >= 1 ? Math.max(1, Math.min(32, Math.trunc(num))) : 0;
					await dispatch({
						extensionId: "team-studio",
						action: "set_project_wip",
						payload: {
							projectKey: proj.key,
							workspaceId: proj.workspaceId,
							cwd: proj.cwd,
							limit
						}
					});
				} finally {
					setBusyKey("");
				}
			};
			return h("section", {
				style: BOX,
				"data-ts-settings-wip": "true"
			}, h("strong", null, t("bsSettingsWipTitle")), h("div", { style: {
				fontSize: "12px",
				color: "var(--dsw-alias-label-secondary, inherit)"
			} }, t("bsSettingsWipDesc")), projects.length === 0 ? h("div", { style: {
				fontSize: "12px",
				color: "var(--dsw-alias-label-secondary, inherit)"
			} }, t("bsSettingsNoProjects")) : h("div", { style: {
				display: "flex",
				flexDirection: "column",
				gap: "8px"
			} }, ...projects.map((proj) => {
				const limit = Number(projectLimits[proj.key] ?? 0);
				const activeCount = Number(activeByProject[proj.key] ?? 0);
				return h("div", {
					key: proj.key,
					style: {
						display: "flex",
						alignItems: "center",
						justifyContent: "space-between",
						gap: "8px",
						flexWrap: "wrap",
						padding: "6px 9px",
						borderRadius: "8px",
						background: "var(--dsw-alias-bg-layer-1, rgba(128,128,128,0.04))",
						border: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.18))"
					}
				}, h("div", {
					style: {
						display: "flex",
						flexDirection: "column",
						gap: "2px",
						minWidth: 0
					},
					title: proj.fullPath
				}, h("strong", { style: { fontSize: "12px" } }, proj.label), h("span", { style: {
					fontSize: "11px",
					color: "var(--dsw-alias-label-secondary, inherit)",
					overflow: "hidden",
					textOverflow: "ellipsis"
				} }, `${proj.fullPath} · ${t("bsActiveCountLabel")}: ${activeCount}`)), h("select", {
					style: {
						...INPUT,
						width: "auto",
						minWidth: "140px"
					},
					disabled: busyKey === proj.key,
					value: limit > 0 ? String(limit) : "0",
					onChange: (e) => {
						updateLimit(proj, e.target.value);
					}
				}, h("option", { value: "0" }, t("bsWipUnlimited")), ...[
					1,
					2,
					3,
					4,
					5,
					6,
					8,
					10,
					16
				].map((n) => h("option", {
					key: n,
					value: String(n)
				}, `${n} ${t("bsMaxShort")}`))));
			})));
		}
		return {
			CardDecoration,
			DetailSection,
			SettingsSection
		};
	}
	//#endregion
	//#region client-next.js
	window.__ModuleLoader__.load({
		id: "@local/dsh-team-studio",
		factory(require) {
			const React = require("react");
			const h = React.createElement;
			const buildId = "team-studio-unified-1";
			const NS = "teamStudioNext";
			const TYPES = [
				"start",
				"role",
				"team",
				"artifact",
				"condition",
				"parallel",
				"join",
				"approval",
				"subflow",
				"end"
			];
			const ACTIVE = [
				"queued",
				"running",
				"waiting_input",
				"pausing",
				"paused",
				"stopping",
				"recovery_required"
			];
			const ru = {
				...planReviewText.ru,
				...boardText.ru,
				...teamEditorText.ru,
				...drawerText.ru,
				...pipelineEditorText.ru,
				...boardSeatsText.ru,
				action_ITEM_HAS_ACTIVE_RUN: "Сначала завершите активный запуск.",
				action_CWD_WRITE_CONFLICT: "В этой папке уже выполняется другая пишущая задача. Включите Git-ветку (worktree) для параллельной работы или дождитесь завершения.",
				action_TEAM_REQUIRED: "Сначала выберите и назначьте опубликованную команду.",
				action_ACCEPTED_ITEM: "Принятый результат нельзя запускать повторно без новой проверки задачи.",
				action_NATIVE_HOST_RUN_ACTIVE: "Уже есть активный запуск команды. Завершите или отмените его.",
				action_NATIVE_HOST_SCOPE_ACTIVE: "Предыдущая команда ещё завершает работу.",
				action_NATIVE_TOTAL_TOKEN_BUDGET_REQUIRED: "Опубликуйте команду с общим лимитом токенов.",
				action_ACCEPTANCE_REQUIRES_CURRENT_SUCCESSFUL_RUN: "Принять можно только подтверждённый результат текущего запуска.",
				action_RUN_NOT_PAUSABLE: "Сейчас пауза недоступна.",
				action_RUN_NOT_STOPPABLE: "Этот запуск уже завершён.",
				action_RUN_NOT_RESUMABLE: "Продолжение в этом состоянии недоступно.",
				action_EXECUTIONS_STILL_DRAINING: "Агенты ещё завершают работу.",
				action_RECOVERY_RECONCILIATION_REQUIRED: "Сначала проверьте последствия предыдущей попытки.",
				action_HOST_CHECK_REQUIRES_TRUSTED_EXEC: "Команда проверки этапа требует политику команды «Доверенные процессы». Переключите политику во вкладке «Команды» и опубликуйте новую версию.",
				action_USER_ONLY: "Это действие разрешено только пользователю в интерфейсе Team Studio.",
				action_DIRTY_WORKTREE: "В папке worktree остались незакоммиченные изменения — очистка пропущена.",
				checkLogBtn: "📄 Лог проверки",
				outputSummary: "Вывод команды",
				cleanupSkippedNotice: "Очистка worktree пропущена",
				cleanupTimeoutLabel: "Таймаут очистки (сек)",
				cleanupFailedNotice: "Задача принята, но команда очистки worktree завершилась с ошибкой — проверьте лог в карточке Git.",
				trustedExecPolicyHint: "⚠ Команды проверки и очистки выполняются только для команд с политикой «Доверенные процессы» (сейчас эта команда не доверенная).",
				reviewTeamPlan: "Проверить план команды",
				cardMoved: "Карточка перемещена",
				dragCardHelp: "Перетащите за ручку или выберите «Переместить». Запуск и приёмка выполняются отдельно.",
				dragCard: "Переместить карточку",
				unnamedTeam: "Команда",
				teamUnavailable: "Команда недоступна",
				moveNotAllowed: "В эту колонку карточку переносить нельзя",
				movingCard: "Сохраняем перенос…",
				dropCardHere: "Перенести сюда",
				action_metadata_unavailable: "Обновите данные: сервер не подтвердил доступные действия.",
				action_stale_metadata: "Карточка изменилась. Обновите данные.",
				action_move_forbidden: "Сначала завершите активный запуск.",
				action_action_forbidden: "Действие недоступно в текущем состоянии.",
				absoluteProjectRequired: "Укажите полный путь к рабочей папке проекта.",
				maxTotalTokens: "Общий лимит токенов",
				totalTokenHelp: "Общая квота входа и выхода для всего запуска (контролируется движком по ходу этапов; при превышении — budget_exceeded); лимит одного ответа задаётся отдельно.",
				totalTokenMissing: "Для запуска analysis-команды задайте общий лимит токенов и опубликуйте версию.",
				technicalDetails: "Технические сведения",
				storageUnavailable: "Состояние хранилища не подтверждено",
				storageRecoveryHelp: "Управляющие действия закрыты. Не повторяйте запуск: сначала требуется восстановление хранилища и сверка состояния в Host. Обновление страницы не снимает карантин.",
				moveConflict: "Карточка уже изменена. Данные перечитаны; проверьте состояние и повторите перенос.",
				planChanged: "План или попытка изменились. Обновите данные и просмотрите план заново.",
				editResetsStatus: "Сохранение изменений вернёт задачу во «Входящие» и потребует новой проверки.",
				backToCard: "Назад к карточке",
				nativeBackend: "NativeTeamDriver · внутренний режим",
				sessionFirstBackend: "💬 Единый серверный движок",
				legacyBackend: "Совместимый режим",
				legacyBackendHelp: "Исторический запуск или совместимый режим; новые запуски используют единый серверный конвейер.",
				status_budget_exceeded: "Лимит токенов",
				openSessionDialog: ">_ Открыть диалог",
				openWaitingChat: ">_ Перейти в чат и ответить",
				waitingChatNotice: "⏸ Модель приостановлена и ожидает подтверждения инструмента или ответа на вопрос в чате сессии.",
				roleDialogs: "Диалоги этапов / ролей",
				reworkBtn: "↩ На доработку",
				reworkInstructions: "Что доработать (команда продолжит в том же диалоге)",
				reworkSubmit: "▶ Отправить на доработку",
				lastChatNote: "Последний ручной ответ в чате",
				reviewSectionTitle: "Приёмка или возврат на доработку",
				inputHash: "Хэш входных данных",
				overview: "Обзор",
				tasks: "Задачи",
				history: "История",
				awaitingYou: "Ждёт вашего действия",
				noPendingActions: "Нет ожидающих решений",
				draftRevision: "Черновик r",
				publishedRevision: "Опубликовано v",
				publishedSnapshot: "Опубликованный снимок",
				hashUnavailable: "Хэш не предоставлен сервером",
				noPublishedRevision: "Нет опубликованных версий",
				staleExecution: "Историческая или несопоставленная попытка",
				projectionWarnings: "Предупреждения данных",
				noInnerTasks: "Внутренние задачи не предоставлены",
				effects: "Внешние действия",
				effectCompleted: "Вызов провайдера завершён",
				effectPending: "Исход действия не подтверждён",
				effectUnknown: "Исход действия неизвестен",
				effectEvidence: "Журнал управляемых файловых и процессных инструментов. Завершение вызова не означает проверки результата или отката. OpenSpec и ручной экспорт пока не включены.",
				deliveryAccepted: "Принято транспортом",
				deliveryPending: "Исход не подтверждён",
				deliveryUnknown: "Ошибка вызова: исход доставки неизвестен",
				deliveryEvidence: "Принятие транспортом не означает прочтения или принятия результата адресатом. Неподтверждённые сообщения не отправляются повторно автоматически.",
				saveBeforeHelper: "Сначала сохраните изменения команды и процесса: помощник работает с сохранёнными версиями и не должен затирать локальные правки.",
				reconciliationMode: "После сверки",
				retryVerified: "Повторить после проверки последствий",
				abandonVerified: "Прекратить запуск, сохранив сведения о последствиях",
				transportFixHint: "Задача запускалась на версии команды с провайдером deepseek-account, транспорт которого недоступен. Можно в 1 клик переключить проблемные роли на рабочую модель, опубликовать новую версию команды и сразу перезапустить задачу:",
				transportFixBtn: "⚡ Переключить модель команды, опубликовать и перезапустить",
				continueBannerWithChat: "💬 Прерванный этап завершён в диалоге роли — можно засчитать ответ модели как результат этапа и сразу запустить следующий шаг:",
				continueBannerInterrupted: "⏸ Выполнение остановилось на этапе — можно продолжить пайплайн с этого места (ранее выполненные этапы сохранятся):",
				continueAdoptRunBtn: "✓ Засчитать ответ из чата →",
				continueAdoptFinishBtn: "✓ Засчитать ответ из чата и завершить",
				continueRetryStageBtn: "↻ Повторить этап",
				readOnlyStage: "Этап только для чтения: без записи и процессов",
				requiredArtifacts: "Обязательные артефакты (spec, design, tasks, report, result; через запятую)",
				reconcileEvidence: "Результат сверки внешних действий: что проверено и почему продолжение безопасно",
				reconcileAction: "Зафиксировать сверку и продолжить",
				truncated: "Показан фрагмент. Полные материалы доступны в артефактах.",
				commandApproval: "Подтверждение команды процесса",
				commandWarning: "ДОВЕРЕННОЕ исполнение без OS-песочницы. Проверьте точный скрипт и рабочую папку; подтверждение относится только к этой команде.",
				executions: "Исполнения и модели",
				before: "До",
				after: "После",
				title: "Team studio",
				teams: "Команды",
				workflows: "Процессы",
				board: "Доска",
				helper: "Помощник",
				refresh: "Обновить",
				close: "Закрыть",
				loading: "Загрузка…",
				empty: "Пока нет",
				select: "Выберите…",
				new: "Создать",
				save: "Сохранить черновик",
				publish: "Опубликовать версию",
				saved: "Черновик сохранён",
				published: "Версия опубликована",
				unsaved: "Есть несохранённые изменения",
				discard: "Отбросить несохранённые изменения?",
				name: "Название",
				description: "Описание",
				prompt: "Инструкция",
				model: "Модель",
				effort: "Уровень рассуждения",
				auto: "Подходящий уровень модели",
				lead: "Координатор",
				roles: "Исполнители",
				roleName: "Имя роли (латиница)",
				addRole: "Добавить роль",
				remove: "Удалить",
				tools: "Разрешённые инструменты",
				policy: "Политика исполнения",
				analysis: "Анализ: без записи и процессов",
				projectEdit: "Изменение проекта: без shell",
				trusted: "Доверенные процессы: НЕ песочница",
				policyWarning: "Worktree и рабочая папка не являются OS-песочницей. Shell и тестовые скрипты могут обращаться к сети и другим файлам. Публикуйте такие права только для доверенного исполнения.",
				trustConfirm: "Опубликовать команду с доверенным выполнением процессов без гарантированной OS-изоляции?",
				revision: "Версия",
				maxSteps: "Шагов на запуск",
				timeoutSeconds: "Лимит времени, секунд",
				maxMessages: "Сообщений",
				maxParallel: "Параллельных исполнителей",
				maxAttempts: "Попыток на этап",
				maxTokens: "Токенов ответа на один запрос",
				limits: "Ограничения",
				addNode: "Добавить блок",
				nodeType: "Тип блока",
				nodeId: "ID блока",
				label: "Название блока",
				config: "Настройки блока",
				connect: "Соединить",
				from: "От блока",
				to: "К блоку",
				when: "Переход",
				always: "Всегда",
				pass: "Успех / да",
				fail: "Отказ / нет",
				edges: "Связи",
				validate: "Проверить процесс",
				valid: "Процесс корректен",
				flowHelp: "Перетаскивайте блок за заголовок или перемещайте стрелками клавиатуры. Связи создаются элементами ниже. Циклы запрещены; повтор задаётся числом попыток.",
				nodeHelp: "Выберите блок для редактирования",
				moveNode: "Выбрать / переместить блок",
				role: "Роль",
				teamVersion: "Опубликованная команда",
				flowVersion: "Сценарий этапов",
				currentTeam: "Команда текущего запуска",
				sourceNode: "Источник данных",
				conditionField: "Поле результата",
				operator: "Оператор",
				value: "Значение (JSON)",
				artifactType: "Тип артефакта",
				content: "Содержимое",
				openspec: "Артефакт OpenSpec (без неявного экспорта в проект)",
				x: "X",
				y: "Y",
				task: "Задача",
				criteria: "Критерии приёмки",
				cwd: "Рабочая папка (не песочница)",
				context: "Дополнительный контекст",
				files: "Выбранные файлы, по одному в строке",
				priority: "Приоритет 0–9",
				createItem: "Новая задача",
				saveItem: "Сохранить задачу",
				start: "Запустить",
				accept: "Принять результат",
				acceptedNotice: "Результат принят — задача перенесена в «Готово»",
				restoredNotice: "Задача возвращена на доску",
				archivedNotice: "Задача убрана в архив",
				deletedNotice: "Задача удалена",
				copiedNotice: "✓ Скопировано",
				inspect: "Открыть",
				move: "Переместить",
				boardHelp: "Перемещение не запускает и не отменяет работу. Успешный запуск переходит на проверку, приёмка — отдельное действие.",
				status: "Состояние",
				run: "Запуск",
				pause: "Пауза",
				resume: "Продолжить",
				stop: "Остановить",
				reconcile: "Проверил состояние внешних действий; безопасно продолжить",
				reconcileWarning: "После сбоя сначала проверьте реальные эффекты. Повтор не должен дублировать внешние изменения.",
				stopConfirm: "Остановить запуск и его подкоманды? Это не откатывает уже выполненные действия.",
				approve: "Подтвердить",
				reject: "Отклонить",
				decision: "Комментарий к решению",
				gate: "Требуется ваше решение",
				artifacts: "Артефакты",
				messages: "Сообщения",
				result: "Результат",
				errors: "Ошибки",
				events: "События запуска",
				send: "Отправить",
				messageTarget: "Получатель / узел",
				messageKind: "Тип сообщения",
				message: "Сообщение",
				question: "Вопрос",
				answer: "Ответ",
				blocker: "Блокер",
				export: "Экспортировать в OpenSpec",
				exportConfirm: "Экспортировать выбранный артефакт в проект? Это действие записи, требующее разрешённой политики.",
				helperIntro: "Опишите команду или процесс. Помощник предлагает изменения, но не публикует их и не выдаёт себе права. Используется модель координатора выбранной команды.",
				helperStart: "Подготовить предложение",
				helperApply: "Применить к черновикам",
				helperStatus: "Обновить предложение",
				helperPrompt: "Что требуется изменить?",
				proposed: "Предложение",
				changes: "Изменения",
				applyConfirm: "Применить предложение только к черновикам? Публикация и выдача прав выполняются отдельно.",
				chooseSaved: "Сначала выберите или сохраните команду",
				dockTitle: "Задача команде",
				dockHelp: "Отправка создаёт отдельную задачу, связанную с этим чатом. Обычный собеседник не заменяется. Вся история чата автоматически не передаётся.",
				dockTask: "Постановка для команды",
				dockSend: "Передать команде",
				dockToBoard: "На доску",
				dockToBoardCreated: "Карточка создана на доске:",
				dockCreated: "Команда запущена. Подробности доступны на доске Team studio.",
				openTaskBoard: "Доска задач ↗",
				pipelinesTab: "Сценарии",
				dockColumn: "Колонка при создании",
				dockTodo: "To Do (в очередь)",
				dockBacklog: "Backlog (черновик)",
				dockPipeline: "Сценарий этапов",
				dockPolicy: "Приёмка",
				dockPolicyReview: "Человек на приёмке",
				dockPolicyAuto: "Автоприёмка лидом",
				dockFolderAuto: "Папка проекта",
				dockChangeFolder: "Изменить папку",
				dockOpenBoard: "Открыть доску ↗",
				dockSendToBoard: "Отправить на доску",
				dockMoreOptions: "Параметры и папка ▾",
				dockHideOptions: "Скрыть параметры ▴",
				dockNoTeamsHint: "Сначала создайте и опубликуйте хотя бы одну команду в Team Studio.",
				dockCreateTeamBtn: "Создать команду →",
				dockQuickBadge: "Быстрая постановка",
				dockContextNote: "Передаются только постановка и критерии",
				dockCriteriaPlaceholder: "Например: 0 ошибок в тестах, короткий отчёт…",
				localOnly: "Один владелец, локальный Host. Изменения шаблона не меняют активные запуски.",
				invalidJson: "Некорректный JSON",
				edit: "Изменить",
				unavailable: "Недоступно",
				failed: "Ошибка операции",
				noOrigin: "Откройте чат, чтобы связать задачу",
				noWorkflow: "Сценарий по умолчанию",
				stagePreviewConfigure: "Настроить ↗",
				readManifest: "В контекст войдут только введённая постановка, дополнительные сведения и выбранные файлы.",
				dockStep1Triage: "✨ 1. Оценить задачу диспетчером",
				dockTriaging: "⏳ Диспетчер анализирует задачу…",
				dockStep2Confirm: "✓ 2. Подтвердить и отправить на доску",
				dockSaveBacklogOnly: "В Backlog без оценки",
				dockCreateDraftBtn: "✨ Создать черновик команды в Team Studio →",
				dockCreatingDraft: "Создаём черновик…",
				triageDraftFocusedNotice: "✨ Черновик команды создан диспетчером — проверьте роли, права и нажмите «Сохранить и опубликовать».",
				triageAiBadge: "ИИ-диспетчер",
				triageAutoBadge: "Авто-триаж",
				triageMatchOk: "✓ Команда подходит",
				triageNeedCreate: "⚠ Нужна новая команда",
				triageDraftCreatedWait: "Черновик создан в Team Studio. Опубликуйте его там — и новая команда автоматически выберется здесь.",
				triageReevaluate: "↻ Переоценить",
				triageHelperBadge: "✨ Помощник подбора команды",
				triageHelperIdleHint: "Опишите задачу выше и нажмите «Подобрать команду» — ИИ-диспетчер проверит права и роли существующих команд или соберёт черновик новой.",
				triageHelperEmptyHint: "Сначала введите постановку задачи выше",
				triageFindBtn: "✨ Подобрать команду",
				dockRunTeamConfirm: "✓ Запустить выбранную команду",
				dockSaveStudioBoard: "Входящие на доску",
				dockSaveUnassigned: "Входящие без команды",
				dockClearDraft: "Очистить",
				dockDeferredPending: "📌 Отложенная карточка сохранена во «Входящих» — команда подставится после публикации, дубль не создастся.",
				dockDeferredReady: "✓ Отложенная карточка связана с выбранной командой и готова к запуску.",
				noTeamUnassigned: "⏳ Без команды (выбрать позже)",
				dockOpenStudioBtn: "Team Studio ↗",
				prefillFromExisting: "Предзаполнить из существующей задачи",
				prefillChoosePlaceholder: "— Выберите задачу для предзаполнения —",
				prefilledBanner: "📋 Предзаполнено на основе задачи:",
				cloneFromRunBtn: "⧉ Создать на основе",
				dockPrefillPlaceholder: "📋 Из задачи…",
				workspaceSelectLabel: "Рабочая папка проекта",
				workspaceSelectPlaceholder: "— Выберите рабочую папку Харнеса —",
				workspaceCustomOption: "✏️ Указать другой путь вручную…",
				workspaceBrowseBtn: "📂 Обзор…",
				workspaceBrowsing: "⏳ Выбор…",
				workspaceRecentBadge: "недавняя",
				workspaceManualToggle: "✎ Путь вручную",
				workspaceUseCurrentDir: "✓ Выбрать эту папку",
				kanbanItemPreview: "Канбан-этапы по ролям:",
				initialColumnLabel: "Стартовый статус / колонка",
				initialColumnBacklog: "backlog — Входящие (без автозапуска)",
				reworkTargetColumn: "Вернуть на колонку / этап",
				reworkCurrentStage: "Текущий этап",
				advanceToReviewBtn: "→ На проверку",
				dockKanbanSend: "📋 В колонку канбана:",
				returnToBacklogBtn: "↩ Входящие",
				stopAndBacklogBtn: "⏹ Стоп и во входящие",
				returnedToBacklogNotice: "Задача возвращена во «Входящие»",
				cardStageBadgePrefix: "Статус:",
				status_backlog: "Входящие",
				status_ready: "Готово к запуску",
				status_running: "В работе",
				status_review: "На проверке",
				status_done: "Готово",
				status_blocked: "Заблокировано",
				status_queued: "В очереди",
				status_waiting_input: "Ожидает решения",
				status_pausing: "Приостановка",
				status_paused: "Приостановлено",
				status_stopping: "Остановка",
				status_succeeded: "Успешно",
				status_failed: "Ошибка",
				status_cancelled: "Отменено",
				status_recovery_required: "Требуется восстановление",
				status_pending: "Ожидает",
				status_skipped: "Пропущено",
				node_start: "Вход",
				node_role: "Специалист",
				node_team: "Команда",
				node_artifact: "Артефакт",
				node_condition: "Условие",
				node_parallel: "Параллельно",
				node_join: "Сбор результатов",
				node_approval: "Решение человека",
				node_subflow: "Подпроцесс",
				node_end: "Итог",
				action_CONTINUE_NOT_AVAILABLE: "Не удалось продолжить с прерванного этапа: проверьте состояние запуска или повторите заново.",
				action_CHAT_REPLY_MISSING: "В чате роли пока нет подходящего ответа модели для зачёта. Откройте чат или нажмите «Повторить этап».",
				validationFailedPrefix: "Проверьте заполнение полей:",
				validationField_title: "Название",
				validationField_description: "Задача",
				validationField_criteria: "Критерии приёмки",
				validationField_cwd: "Рабочая папка",
				validationField_provider: "Провайдер / модель",
				validationField_model: "Модель",
				validationField_prompt: "Инструкция",
				validationField_name: "Название",
				validationField_roles: "Исполнители",
				validationField_coordinator: "Координатор",
				validationField_workflow: "Процесс",
				validationField_nodes: "Блоки",
				validationField_edges: "Связи",
				validationField_maxTokens: "Токенов на ответ",
				validationField_maxTotalTokens: "Общий лимит токенов",
				validationField_maxSteps: "Шагов на запуск",
				validationField_timeoutSeconds: "Лимит времени",
				validationField_maxMessages: "Сообщений",
				validationField_maxParallel: "Параллельных исполнителей",
				validationField_maxAttempts: "Попыток на этап",
				validationField_label: "Название блока",
				validationField_content: "Содержимое",
				validationMsgRequired: "не должно быть пустым",
				validationMsgMinChars: "минимум {n} симв.",
				validationMsgMaxChars: "не длиннее {n} символов",
				validationMsgMinItems: "выберите минимум {n}",
				validationMsgMaxItems: "не более {n} элементов",
				validationMsgMinNum: "не меньше {n}",
				validationMsgMaxNum: "не больше {n}",
				validationMsgInvalidType: "некорректное или пустое значение",
				dockGitToggle: "🌿 В ветке",
				dockGitToggleActive: "🌿 В ветке ✓",
				dockGitBarLabel: "🌿 Git worktree:",
				dockGitBasePrefix: "от",
				dockGitBasePlaceholder: "база: main",
				commitsShort: "комм.",
				filesShort: "файл.",
				triagePublishedReady: "Опубликована новая команда",
				canConfirmStart: "Можно подтверждать запуск.",
				recoveryAwaitDecision: "Требуется сверка последствий или остановка перед продолжением запуска.",
				recoveryResumeHint: "Подтвердите отсутствие дублирующих изменений (отметьте чекбокс и заполните сверку) и нажмите «Зафиксировать сверку и продолжить», либо нажмите «Остановить» для сброса блокировки.",
				waitingChatShort: "⏸ Ожидает ответа/подтверждения в чате роли",
				rawJsonLabel: "Исходный JSON результата",
				errorBoundaryTitle: "Ошибка отображения модуля Team Studio",
				errorBoundaryBody: "Компонент столкнулся с непредвиденной ошибкой рендеринга.",
				errorBoundaryRetry: "Повторить отображение",
				messagesTerminalHint: "Запуск уже завершён — отправка новых сообщений недоступна.",
				heroOpenDock: "Задача команде",
				flowStagesDroppedWarn: "Сценарий переведён в режим произвольного DAG: декларативные настройки этапов (условия, видимость критериев, возврат) сброшены.",
				assistantScopeLabel: "Область применения",
				assistantScopeBoth: "Команда и процесс",
				assistantScopeTeam: "Только команда",
				assistantScopeWorkflow: "Только процесс",
				assistantDirtyTeamWarn: "Во вкладке «Команды» есть несохранённые правки — сохраните черновик команды перед применением.",
				assistantDirtyWorkflowWarn: "Во вкладке «Сценарии» есть несохранённые правки — сохраните черновик сценария перед применением.",
				itemSavedMoveFailed: "Карточка сохранена во «Входящих», но перенос/автозапуск не выполнен:",
				itemSavedStartFailed: "Карточка сохранена, но запуск не выполнен:",
				sseLive: "● Live",
				sseConnecting: "↻ Подключение…",
				sseReconnecting: "↻ Переподключение…",
				ssePolling: "⏱ Опрос",
				sseError: "⚠ Ошибка синхр.",
				saveAndStartItem: "Сохранить и запустить",
				editResetsStatusSmart: "Изменение условий, папки, команды или сценария вернёт задачу во «Входящие»; изменение только названия или приоритета сохранит статус.",
				attemptLabel: "Попытка",
				historicalRunHint: "Исторический запуск (только чтение). Активные действия привязаны к текущей попытке.",
				runCompareTitle: "Сравнение попыток / артефактов",
				runDurationLabel: "Длительность",
				runTokensLabel: "Токены",
				assistantCancelBtn: "⏹ Отменить помощника",
				assistantDiscardBtn: "Сбросить предложение",
				assistantEscalationWarn: "⚠ Повышение прав или смена модели в предложении:",
				assistantCompactedNote: "Контекст больших черновиков автоматически сжат до лимита.",
				assistantTimeoutHint: "Помощник отвечает дольше обычного — можно подождать или отменить.",
				cloneBtn: "⧉ Копировать",
				deleteBtn: "🗑 Удалить",
				deleteTeamConfirm: "Удалить эту команду и её опубликованные ревизии? Действие нельзя отменить.",
				deleteWorkflowConfirm: "Удалить этот сценарий и его опубликованные ревизии? Действие нельзя отменить.",
				showArchivedTeams: "Архивные команды",
				archiveTeamLabel: "Архивирована",
				dagZoomIn: "+",
				dagZoomOut: "−",
				dagZoomFit: "Вписать",
				dockBoardTargetLabel: "Куда отправить",
				dockBoardTargetExternal: "Общая доска задач",
				dockBoardTargetStudio: "Доска Team Studio",
				dockDraftSaveError: "Черновик не сохранён (localStorage)",
				openspecTargetPrefix: "Папка экспорта OpenSpec:",
				staleConflictRefreshBtn: "Обновить данные",
				staleTeamConflict: "Черновик команды был изменён в другом окне. Обновите данные перед сохранением.",
				staleWorkflowConflict: "Черновик сценария был изменён в другом окне. Обновите данные перед сохранением.",
				staleItemConflict: "Версия задачи изменилась на сервере. Обновите карточку перед повторным сохранением.",
				staleRunConflict: "Версия запуска уже обновилась на сервере. Обновите детали.",
				confirmCancelBtn: "Отмена",
				confirmProceedBtn: "Подтвердить",
				sendMessagePlaceholder: "Уточнение координатору или выбранному этапу…",
				action_TEAM_IN_USE: "Нельзя удалить команду: она используется в карточках, активных запусках или сценариях.",
				action_WORKFLOW_IN_USE: "Нельзя удалить сценарий: он используется в карточках, запусках или командах.",
				action_BUILTIN_TEAM_PROTECTED: "Встроенную команду нельзя удалить.",
				action_BUILTIN_WORKFLOW_PROTECTED: "Встроенный сценарий нельзя удалить.",
				action_REVISION_DOES_NOT_BELONG_TO_DRAFT: "Выбранная ревизия принадлежит другой команде.",
				action_MESSAGE_CONTENT_REQUIRED: "Введите текст сообщения перед отправкой.",
				action_RUN_ALREADY_TERMINAL: "Запуск уже завершён — отправка сообщений недоступна.",
				action_ITEM_ARCHIVED: "Карточка в архиве — сначала верните её на доску.",
				action_WORKTREE_OWNERSHIP_CONFLICT: "Git worktree занят другой карточкой.",
				stageTimelineTitle: "Этапы и ход выполнения"
			};
			const en = {
				...ru,
				...planReviewText.en,
				...boardText.en,
				...teamEditorText.en,
				...drawerText.en,
				...pipelineEditorText.en,
				...boardSeatsText.en,
				action_ITEM_HAS_ACTIVE_RUN: "Finish the active run first.",
				action_ACCEPTED_ITEM: "An accepted result cannot be restarted without reviewing the task again.",
				action_NATIVE_HOST_RUN_ACTIVE: "A team run is already active. Finish or stop it first.",
				action_NATIVE_HOST_SCOPE_ACTIVE: "The previous team run is still shutting down.",
				action_NATIVE_TOTAL_TOKEN_BUDGET_REQUIRED: "Publish a team with an explicit total token budget.",
				action_ACCEPTANCE_REQUIRES_CURRENT_SUCCESSFUL_RUN: "Only a verified result from the current successful run can be accepted.",
				action_RUN_NOT_PAUSABLE: "Pause is unavailable in the current state.",
				action_RUN_NOT_STOPPABLE: "This run has already finished.",
				action_RUN_NOT_RESUMABLE: "Resume is unavailable in the current state.",
				action_EXECUTIONS_STILL_DRAINING: "Agents are still draining.",
				action_RECOVERY_RECONCILIATION_REQUIRED: "Reconcile external effects from the previous attempt first.",
				action_CONTINUE_NOT_AVAILABLE: "Cannot continue from the interrupted stage; check the run state or retry.",
				action_CHAT_REPLY_MISSING: "No suitable model reply found in the role chat yet. Open chat or click Retry stage.",
				action_HOST_CHECK_REQUIRES_TRUSTED_EXEC: "Stage checkCommand requires team policy \"Trusted processes\". Update the team policy in Teams and publish a new revision.",
				action_USER_ONLY: "This action is restricted to authenticated UI users.",
				action_DIRTY_WORKTREE: "Uncommitted changes remain in the worktree — cleanup was skipped.",
				checkLogBtn: "📄 Check log",
				outputSummary: "Command output",
				cleanupSkippedNotice: "Worktree cleanup skipped",
				cleanupTimeoutLabel: "Cleanup timeout (sec)",
				cleanupFailedNotice: "Task accepted, but the worktree cleanup command failed — check the Git card output.",
				trustedExecPolicyHint: "⚠ Check and cleanup commands only execute for teams with policy \"Trusted processes\" (current team is not trusted-exec).",
				reviewTeamPlan: "Review team plan",
				cardMoved: "Card moved",
				dragCardHelp: "Drag the handle or choose Move. Starting and accepting remain separate actions.",
				dragCard: "Move card",
				unnamedTeam: "Team",
				teamUnavailable: "Team unavailable",
				moveNotAllowed: "This column does not accept this card",
				movingCard: "Saving move…",
				dropCardHere: "Drop here",
				action_metadata_unavailable: "Refresh: server actions are not available.",
				action_stale_metadata: "The card changed. Refresh first.",
				action_move_forbidden: "Finish the active run first.",
				action_CWD_WRITE_CONFLICT: "Another write-capable task is already active in this folder. Enable a Git worktree branch for parallel work or wait until it finishes.",
				action_TEAM_REQUIRED: "Select and assign a published team first.",
				action_action_forbidden: "Action unavailable in this state.",
				absoluteProjectRequired: "Enter the full path to the project directory.",
				maxTotalTokens: "Total token budget",
				totalTokenHelp: "Total input+output token budget enforced live across turns and stages (settles as budget_exceeded when hit); per-response output cap remains separate.",
				totalTokenMissing: "Set and publish an explicit total token budget before starting analysis.",
				technicalDetails: "Technical details",
				storageUnavailable: "Storage state is unconfirmed",
				storageRecoveryHelp: "Controls are closed. Do not retry execution: reopen storage and reconcile through the Host first. Refresh does not clear quarantine.",
				moveConflict: "The card changed. Data was refreshed; inspect its state before moving again.",
				planChanged: "The plan or attempt changed. Refresh and review the current plan.",
				editResetsStatus: "Saving changes returns this task to Backlog and requires a new review.",
				backToCard: "Back to card",
				nativeBackend: "NativeTeamDriver · internal fixture mode",
				sessionFirstBackend: "💬 Unified server engine",
				legacyBackend: "Compatibility path",
				legacyBackendHelp: "Historical run or compatibility path; new runs execute via the unified server pipeline.",
				status_budget_exceeded: "Token budget exceeded",
				openSessionDialog: ">_ Open dialog",
				openWaitingChat: ">_ Open chat & reply",
				waitingChatNotice: "⏸ Model paused waiting for tool approval or user answer in the session chat.",
				roleDialogs: "Stage / role dialogs",
				reworkBtn: "↩ Send to rework",
				reworkInstructions: "Rework instructions (continues in same chat)",
				reworkSubmit: "▶ Start rework",
				lastChatNote: "Latest manual chat reply",
				reviewSectionTitle: "Acceptance or rework",
				inputHash: "Input hash",
				overview: "Overview",
				tasks: "Tasks",
				history: "History",
				awaitingYou: "Awaiting you",
				noPendingActions: "No pending decisions",
				draftRevision: "Draft r",
				publishedRevision: "Published v",
				publishedSnapshot: "Published snapshot",
				hashUnavailable: "Hash not supplied by server",
				noPublishedRevision: "No published revisions",
				staleExecution: "Historical or unmatched attempt",
				projectionWarnings: "Data warnings",
				noInnerTasks: "Inner tasks not supplied",
				effects: "External actions",
				effectCompleted: "Provider call completed",
				effectPending: "Outcome unconfirmed",
				effectUnknown: "Effect outcome unknown",
				effectEvidence: "Journal of managed file/process tools. Provider completion is not result acceptance or rollback. OpenSpec and manual exports are not included yet.",
				deliveryAccepted: "Accepted by transport",
				deliveryPending: "Outcome unconfirmed",
				deliveryUnknown: "Call failed: delivery outcome unknown",
				deliveryEvidence: "Transport acceptance is not recipient acknowledgement or result acceptance. Unconfirmed messages are not automatically resent.",
				saveBeforeHelper: "Save the team and workflow first: the assistant uses saved revisions and must not overwrite unsaved local edits.",
				reconciliationMode: "After reconciliation",
				retryVerified: "Retry after inspecting effects",
				abandonVerified: "Abandon run and retain effect evidence",
				transportFixHint: "This task ran on a team revision using deepseek-account, whose transport failed. Switch affected roles to a working model, publish a new team revision, and restart in 1 click:",
				transportFixBtn: "⚡ Switch team model, publish & restart",
				continueBannerWithChat: "💬 The interrupted stage has a completed reply in the role chat — adopt it as the stage result and continue to the next step:",
				continueBannerInterrupted: "⏸ Execution stopped on a stage — continue the pipeline from here (already completed stages are preserved):",
				continueAdoptRunBtn: "✓ Adopt chat reply →",
				continueAdoptFinishBtn: "✓ Adopt chat reply & finish",
				continueRetryStageBtn: "↻ Retry stage",
				readOnlyStage: "Read-only stage: no writes or processes",
				requiredArtifacts: "Required artifacts (spec, design, tasks, report, result; comma-separated)",
				reconcileEvidence: "External-effect reconciliation: what was checked and why continuing is safe",
				reconcileAction: "Record reconciliation and continue",
				truncated: "Preview truncated. Complete materials are available in artifacts.",
				commandApproval: "Process command approval",
				commandWarning: "TRUSTED execution without an OS sandbox. Review the exact script and working directory; this approval applies only to this command.",
				executions: "Executions and models",
				before: "Before",
				after: "After",
				title: "Team studio",
				teams: "Teams",
				workflows: "Workflows",
				board: "Board",
				helper: "Assistant",
				refresh: "Refresh",
				close: "Close",
				loading: "Loading…",
				empty: "None yet",
				select: "Choose…",
				new: "New",
				save: "Save draft",
				publish: "Publish revision",
				saved: "Draft saved",
				published: "Revision published",
				unsaved: "Unsaved changes",
				discard: "Discard unsaved changes?",
				name: "Name",
				description: "Description",
				prompt: "Instructions",
				model: "Model",
				effort: "Reasoning effort",
				auto: "Model-supported default",
				lead: "Coordinator",
				roles: "Workers",
				roleName: "Role name (lowercase)",
				addRole: "Add role",
				remove: "Remove",
				tools: "Allowed tools",
				policy: "Execution policy",
				analysis: "Analysis: no writes or processes",
				projectEdit: "Project editing: no shell",
				trusted: "Trusted processes: NOT a sandbox",
				policyWarning: "Worktrees and the working directory are not OS sandboxes. Shell and test scripts may access the network and other files. Publish these rights only for trusted execution.",
				trustConfirm: "Publish trusted process execution without guaranteed OS isolation?",
				revision: "Revision",
				maxSteps: "Steps per run",
				timeoutSeconds: "Time limit, seconds",
				maxMessages: "Messages",
				maxParallel: "Parallel workers",
				maxAttempts: "Attempts per node",
				maxTokens: "Output tokens per request",
				limits: "Limits",
				addNode: "Add node",
				nodeType: "Node type",
				nodeId: "Node ID",
				label: "Node label",
				config: "Node settings",
				connect: "Connect",
				from: "From",
				to: "To",
				when: "Transition",
				always: "Always",
				pass: "Pass / yes",
				fail: "Fail / no",
				edges: "Connections",
				validate: "Validate workflow",
				valid: "Workflow valid",
				flowHelp: "Drag a node by its header, or use arrow keys. Connect nodes using the controls below. No cycles; retries are bounded node settings.",
				nodeHelp: "Select a node to edit it",
				moveNode: "Select / move node",
				role: "Role",
				teamVersion: "Published team",
				flowVersion: "Stage scenario",
				currentTeam: "Current run team",
				sourceNode: "Data source",
				conditionField: "Output field",
				operator: "Operator",
				value: "Value (JSON)",
				artifactType: "Artifact type",
				content: "Content",
				openspec: "OpenSpec artifact (no implicit project export)",
				task: "Task",
				criteria: "Acceptance criteria",
				cwd: "Working directory (not a sandbox)",
				context: "Additional context",
				files: "Selected files, one per line",
				priority: "Priority 0–9",
				createItem: "New task",
				saveItem: "Save task",
				start: "Start",
				accept: "Accept result",
				acceptedNotice: "Result accepted — task moved to Done",
				restoredNotice: "Task restored to board",
				archivedNotice: "Task moved to Archive",
				deletedNotice: "Task deleted",
				copiedNotice: "✓ Copied",
				inspect: "Open",
				move: "Move",
				boardHelp: "Moving a card never starts or cancels work. Technical success goes to review; acceptance is a separate action.",
				status: "Status",
				run: "Run",
				pause: "Pause",
				resume: "Resume",
				stop: "Stop",
				reconcile: "I checked external effects; continuing is safe",
				reconcileWarning: "After a crash, reconcile actual external effects before retrying.",
				stopConfirm: "Stop this run and child teams? Completed effects are not rolled back.",
				approve: "Approve",
				reject: "Reject",
				decision: "Decision comment",
				gate: "Your decision is required",
				artifacts: "Artifacts",
				messages: "Messages",
				result: "Result",
				errors: "Errors",
				events: "Run events",
				send: "Send",
				messageTarget: "Recipient / node",
				messageKind: "Message kind",
				message: "Message",
				question: "Question",
				answer: "Answer",
				blocker: "Blocker",
				export: "Export to OpenSpec",
				exportConfirm: "Export this artifact into the project? This writes files and requires a permitted policy.",
				helperIntro: "Describe a team or workflow. The assistant proposes drafts; it cannot publish or grant itself rights. It uses the selected coordinator model.",
				helperStart: "Prepare proposal",
				helperApply: "Apply to drafts",
				helperStatus: "Refresh proposal",
				helperPrompt: "What should change?",
				proposed: "Proposal",
				changes: "Changes",
				applyConfirm: "Apply only to drafts? Publication and grants remain separate.",
				chooseSaved: "Select or save a team first",
				dockTitle: "Team task",
				dockHelp: "Creates a separate task linked to this chat. The resident agent is not replaced; full history is not sent automatically.",
				dockTask: "Task for the team",
				dockSend: "Send to team",
				dockToBoard: "To board",
				dockToBoardCreated: "Card created on board:",
				dockCreated: "Team started. Open Team studio board for details.",
				openTaskBoard: "Task board ↗",
				pipelinesTab: "Scenarios",
				dockColumn: "Initial column",
				dockTodo: "To Do (queue)",
				dockBacklog: "Backlog (draft)",
				dockPipeline: "Stage scenario",
				dockPolicy: "Acceptance policy",
				dockPolicyReview: "Human review",
				dockPolicyAuto: "Lead auto-accept",
				dockFolderAuto: "Project folder",
				dockChangeFolder: "Change folder",
				dockOpenBoard: "Open board ↗",
				dockSendToBoard: "Send to board",
				dockMoreOptions: "Options & folder ▾",
				dockHideOptions: "Hide options ▴",
				dockNoTeamsHint: "Create and publish at least one team in Team Studio first.",
				dockCreateTeamBtn: "Open Team Studio →",
				dockQuickBadge: "Quick dispatch",
				dockContextNote: "Only task and criteria are sent",
				dockCriteriaPlaceholder: "e.g. all tests pass, concise summary…",
				localOnly: "Single owner, local Host. Template edits never silently change active runs.",
				invalidJson: "Invalid JSON",
				edit: "Edit",
				unavailable: "Unavailable",
				failed: "Operation failed",
				noOrigin: "Open a chat to link the task",
				noWorkflow: "Default scenario",
				stagePreviewConfigure: "Customize ↗",
				readManifest: "Only your task text, additional context and selected files are included.",
				dockStep1Triage: "✨ 1. Evaluate with Dispatcher",
				dockTriaging: "⏳ Dispatcher is analyzing the task…",
				dockStep2Confirm: "✓ 2. Confirm & send to board",
				dockSaveBacklogOnly: "Save to Backlog only",
				dockCreateDraftBtn: "✨ Create draft team in Team Studio →",
				dockCreatingDraft: "Creating draft…",
				triageDraftFocusedNotice: "✨ Dispatcher created a team draft — inspect roles, tools and click Save & publish.",
				triageAiBadge: "AI Dispatcher",
				triageAutoBadge: "Auto triage",
				triageMatchOk: "✓ Team fits",
				triageNeedCreate: "⚠ New team recommended",
				triageDraftCreatedWait: "Draft created in Team Studio. Publish it there — the new team will auto-select here.",
				triageReevaluate: "↻ Re-evaluate",
				triageHelperBadge: "✨ Team Selection Helper",
				triageHelperIdleHint: "Describe your task above and click \"Find / propose team\" — the AI Dispatcher checks existing team capabilities or drafts a new team.",
				triageHelperEmptyHint: "Enter a task description above first",
				triageFindBtn: "✨ Find / propose team",
				dockRunTeamConfirm: "✓ Start selected team",
				dockSaveStudioBoard: "Save to Inbox",
				dockSaveUnassigned: "Save unassigned to Inbox",
				dockClearDraft: "Clear",
				dockDeferredPending: "📌 Deferred card saved in Inbox — published team will auto-bind without creating a duplicate.",
				dockDeferredReady: "✓ Deferred card is linked with the selected team and ready to start.",
				noTeamUnassigned: "⏳ Unassigned (choose later)",
				dockOpenStudioBtn: "Team Studio ↗",
				prefillFromExisting: "Prefill from existing task",
				prefillChoosePlaceholder: "— Choose a task to prefill from —",
				prefilledBanner: "📋 Prefilled from task:",
				cloneFromRunBtn: "⧉ Create from this",
				dockPrefillPlaceholder: "📋 From task…",
				workspaceSelectLabel: "Project workspace folder",
				workspaceSelectPlaceholder: "— Choose a Harness workspace —",
				workspaceCustomOption: "✏️ Enter custom folder path…",
				workspaceBrowseBtn: "📂 Browse…",
				workspaceBrowsing: "⏳ Picking…",
				workspaceRecentBadge: "recent",
				workspaceManualToggle: "✎ Edit path",
				workspaceUseCurrentDir: "✓ Use this folder",
				kanbanItemPreview: "Role-bound Kanban stages:",
				initialColumnLabel: "Initial status / column",
				initialColumnBacklog: "backlog — Inbox (no auto-start)",
				reworkTargetColumn: "Return to column / stage",
				reworkCurrentStage: "Current stage",
				advanceToReviewBtn: "→ Move to review",
				dockKanbanSend: "📋 To Kanban column:",
				returnToBacklogBtn: "↩ Inbox",
				stopAndBacklogBtn: "⏹ Stop & return to Inbox",
				returnedToBacklogNotice: "Task returned to Inbox",
				cardStageBadgePrefix: "Status:",
				status_backlog: "Inbox",
				status_ready: "Ready",
				status_running: "Running",
				status_review: "Review",
				status_done: "Done",
				status_blocked: "Blocked",
				status_queued: "Queued",
				status_waiting_input: "Waiting for input",
				status_pausing: "Pausing",
				status_paused: "Paused",
				status_stopping: "Stopping",
				status_succeeded: "Succeeded",
				status_failed: "Failed",
				status_cancelled: "Cancelled",
				status_recovery_required: "Recovery required",
				status_pending: "Pending",
				status_skipped: "Skipped",
				node_start: "Start",
				node_role: "Role",
				node_team: "Team",
				node_artifact: "Artifact",
				node_condition: "Condition",
				node_parallel: "Parallel",
				node_join: "Join",
				node_approval: "Human decision",
				node_subflow: "Subworkflow",
				node_end: "Result",
				validationFailedPrefix: "Please check fields:",
				validationField_title: "Name",
				validationField_description: "Task",
				validationField_criteria: "Acceptance criteria",
				validationField_cwd: "Working directory",
				validationField_provider: "Provider / model",
				validationField_model: "Model",
				validationField_prompt: "Instructions",
				validationField_name: "Name",
				validationField_roles: "Workers",
				validationField_coordinator: "Coordinator",
				validationField_workflow: "Workflow",
				validationField_nodes: "Nodes",
				validationField_edges: "Connections",
				validationField_maxTokens: "Output tokens per request",
				validationField_maxTotalTokens: "Total token budget",
				validationField_maxSteps: "Steps per run",
				validationField_timeoutSeconds: "Time limit",
				validationField_maxMessages: "Messages",
				validationField_maxParallel: "Parallel workers",
				validationField_maxAttempts: "Attempts per node",
				validationField_label: "Node label",
				validationField_content: "Content",
				validationMsgRequired: "must not be empty",
				validationMsgMinChars: "at least {n} characters",
				validationMsgMaxChars: "at most {n} characters",
				validationMsgMinItems: "at least {n} item(s)",
				validationMsgMaxItems: "at most {n} item(s)",
				validationMsgMinNum: "must be at least {n}",
				validationMsgMaxNum: "must be at most {n}",
				validationMsgInvalidType: "invalid or missing value",
				dockGitToggle: "🌿 Worktree",
				dockGitToggleActive: "🌿 Worktree ✓",
				dockGitBarLabel: "🌿 Git worktree:",
				dockGitBasePrefix: "from",
				dockGitBasePlaceholder: "base: main",
				commitsShort: "comm.",
				filesShort: "files",
				triagePublishedReady: "Published new team",
				canConfirmStart: "Ready to confirm start.",
				recoveryAwaitDecision: "Reconciliation or stop required before continuing this run.",
				recoveryResumeHint: "Confirm no duplicate side effects (check the box and describe verification) then click Record reconciliation & continue, or click Stop to unblock.",
				waitingChatShort: "⏸ Waiting for reply or approval in role chat",
				rawJsonLabel: "Raw JSON result",
				errorBoundaryTitle: "Team Studio view error",
				errorBoundaryBody: "This component encountered an unexpected render error.",
				errorBoundaryRetry: "Retry view",
				messagesTerminalHint: "This run has already finished — sending new messages is disabled.",
				heroOpenDock: "Team task",
				flowStagesDroppedWarn: "Scenario converted to custom DAG mode: declarative stage settings (conditions, criteria visibility, rework targets) were cleared.",
				assistantScopeLabel: "Apply scope",
				assistantScopeBoth: "Team and workflow",
				assistantScopeTeam: "Team only",
				assistantScopeWorkflow: "Workflow only",
				assistantDirtyTeamWarn: "The Teams tab has unsaved edits — save the team draft before applying.",
				assistantDirtyWorkflowWarn: "The Scenarios tab has unsaved edits — save the workflow draft before applying.",
				itemSavedMoveFailed: "Card saved in Inbox, but move/auto-start failed:",
				itemSavedStartFailed: "Card saved, but start failed:",
				sseLive: "● Live",
				sseConnecting: "↻ Connecting…",
				sseReconnecting: "↻ Reconnecting…",
				ssePolling: "⏱ Polling",
				sseError: "⚠ Sync error",
				saveAndStartItem: "Save & start",
				editResetsStatusSmart: "Changing spec, folder, team, or workflow resets status to Backlog; editing only title or priority keeps current status.",
				attemptLabel: "Attempt",
				historicalRunHint: "Historical run (read-only). Live actions belong to the current attempt.",
				runCompareTitle: "Attempt / artifact comparison",
				runDurationLabel: "Duration",
				runTokensLabel: "Tokens",
				assistantCancelBtn: "⏹ Cancel assistant",
				assistantDiscardBtn: "Discard proposal",
				assistantEscalationWarn: "⚠ Permission or model change in proposal:",
				assistantCompactedNote: "Large draft definitions were compacted to fit the context limit.",
				assistantTimeoutHint: "Assistant is taking longer than usual — keep waiting or cancel.",
				cloneBtn: "⧉ Clone",
				deleteBtn: "🗑 Delete",
				deleteTeamConfirm: "Delete this team draft and its published revisions? This cannot be undone.",
				deleteWorkflowConfirm: "Delete this workflow draft and its published revisions? This cannot be undone.",
				showArchivedTeams: "Archived teams",
				archiveTeamLabel: "Archived",
				dagZoomIn: "+",
				dagZoomOut: "−",
				dagZoomFit: "Fit",
				dockBoardTargetLabel: "Target board",
				dockBoardTargetExternal: "Shared Task Board",
				dockBoardTargetStudio: "Team Studio Board",
				dockDraftSaveError: "Draft not saved (storage full)",
				openspecTargetPrefix: "OpenSpec target folder:",
				staleConflictRefreshBtn: "Reload data",
				staleTeamConflict: "This team draft was updated elsewhere. Reload before saving.",
				staleWorkflowConflict: "This workflow draft was updated elsewhere. Reload before saving.",
				staleItemConflict: "Task version changed on the server. Refresh and inspect the card before saving again.",
				staleRunConflict: "Run version already changed on the server. Reload details.",
				confirmCancelBtn: "Cancel",
				confirmProceedBtn: "Confirm",
				sendMessagePlaceholder: "Message for coordinator or selected stage…",
				action_TEAM_IN_USE: "Cannot delete team: referenced by cards, active runs, or workflows.",
				action_WORKFLOW_IN_USE: "Cannot delete workflow: referenced by cards, active runs, or teams.",
				action_BUILTIN_TEAM_PROTECTED: "Built-in teams cannot be deleted.",
				action_BUILTIN_WORKFLOW_PROTECTED: "Built-in workflows cannot be deleted.",
				action_REVISION_DOES_NOT_BELONG_TO_DRAFT: "Selected revision belongs to another team draft.",
				action_MESSAGE_CONTENT_REQUIRED: "Enter message content before sending.",
				action_RUN_ALREADY_TERMINAL: "Run is already finished — messages are disabled.",
				action_ITEM_ARCHIVED: "Card is archived — restore it to the board first.",
				action_WORKTREE_OWNERSHIP_CONFLICT: "Git worktree is currently owned by another card.",
				stageTimelineTitle: "Stages & progress"
			};
			const CSS = `
      .tsn{box-sizing:border-box;color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.5;--ts-accent:#2563eb;--ts-accent-hover:#1d4ed8;--ts-accent-soft:rgba(37,99,235,0.10);--ts-accent-border:rgba(37,99,235,0.36);--ts-ok:#059669;--ts-ok-soft:rgba(16,185,129,0.13);--ts-ok-border:rgba(16,185,129,0.38);--ts-warn:#d97706;--ts-warn-soft:rgba(245,158,11,0.14);--ts-warn-border:rgba(245,158,11,0.42);--ts-err:#dc2626;--ts-err-soft:rgba(220,38,38,0.12);--ts-err-border:rgba(220,38,38,0.38)}
      body[data-ds-dark-theme]:not([data-ds-dark-theme="false"]) .tsn,[data-ds-dark-theme]:not([data-ds-dark-theme="false"]) .tsn,[data-theme="dark"] .tsn{--ts-accent:#60a5fa;--ts-accent-hover:#3b82f6;--ts-accent-soft:rgba(96,165,250,0.16);--ts-accent-border:rgba(96,165,250,0.45);--ts-ok:#34d399;--ts-ok-soft:rgba(52,211,153,0.16);--ts-ok-border:rgba(52,211,153,0.45);--ts-warn:#fbbf24;--ts-warn-soft:rgba(251,191,36,0.16);--ts-warn-border:rgba(251,191,36,0.45);--ts-err:#f87171;--ts-err-soft:rgba(248,113,113,0.16);--ts-err-border:rgba(248,113,113,0.45)}
      .tsn .tsn-truncate{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .tsn .tsn-sticky-footer{position:sticky;bottom:-20px;margin:0 -20px -20px;background:var(--dsw-alias-bg-base);padding:12px 20px 16px;border-top:1px solid var(--dsw-alias-border-l1);z-index:2;display:flex;flex-direction:column;gap:8px}.tsn .tsn-sticky-footer-actions{display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap}.tsn .tsn-log-pre{margin:4px 0 0;max-height:200px;overflow:auto;overflow-wrap:anywhere;font-family:ui-monospace,Consolas,monospace;font-size:11.5px}.tsn *{box-sizing:border-box}.tsn-page{height:100%;overflow:auto;background:var(--dsw-alias-bg-layer-2);background:color-mix(in srgb,var(--dsw-alias-bg-layer-2) 60%,var(--dsw-alias-bg-base));padding:18px 24px;container-type:inline-size;container-name:tsn-page}.tsn-wrap{max-width:1500px;margin:auto}.tsn h1{font-size:21px;margin:0;letter-spacing:-0.01em}.tsn h2{font-size:16px;margin:0 0 10px}.tsn h3{font-size:14px;margin:0 0 8px}.tsn p{margin:6px 0}.tsn .muted{color:var(--dsw-alias-label-secondary)}.tsn .small{font-size:12px}.tsn .error{color:var(--dsw-alias-state-error-primary);white-space:pre-wrap;overflow-wrap:anywhere}.tsn .success{color:var(--dsw-alias-state-success-primary)}
      .tsn .row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}.tsn .between{justify-content:space-between}.tsn .stack{display:flex;flex-direction:column;gap:12px}.tsn .tabs,.tsn .team-tabs{display:inline-flex;gap:4px;flex-wrap:wrap;padding:4px;border-radius:10px;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1);margin:0}.tsn .card{background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l1);border-radius:14px;padding:14px 16px;min-width:0;box-shadow:0 2px 8px rgba(15,23,42,0.05)}.tsn .grid{display:grid;grid-template-columns:260px minmax(0,1fr);gap:16px;align-items:start}.tsn .workspace{display:grid;grid-template-columns:minmax(0,1fr) 330px;gap:16px}.tsn .helper{align-self:start;position:sticky;top:0;max-height:85vh;overflow:auto}.tsn .editor-grid{display:grid;grid-template-columns:minmax(0,1fr) 300px;gap:12px}
      .tsn button{min-height:32px;padding:5px 12px;font:inherit;font-size:12.5px;font-weight:500;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);cursor:pointer;transition:border-color .14s,background .14s,box-shadow .14s}.tsn button:hover{border-color:var(--ts-accent)}.tsn button:disabled{opacity:.48;cursor:default}.tsn button.primary{background:linear-gradient(180deg,#3b82f6,#2563eb);border-color:#1d4ed8;color:#fff;font-weight:600;box-shadow:0 2px 6px rgba(37,99,235,0.24)}.tsn button.primary:hover{background:linear-gradient(180deg,#2563eb,#1d4ed8);border-color:#1e40af}.tsn button.selected{border-color:var(--ts-accent);background:var(--ts-accent-soft);color:var(--ts-accent);box-shadow:inset 3px 0 var(--ts-accent)}.tsn .tabs button,.tsn .team-tabs button{min-height:29px;border:1px solid transparent;background:transparent;border-radius:7px;box-shadow:none}.tsn .tabs button.selected,.tsn .team-tabs button[aria-selected=true]{background:var(--dsw-alias-bg-base);border-color:var(--ts-accent-border);color:var(--ts-accent);font-weight:600;box-shadow:0 1px 3px rgba(15,23,42,0.08)}.tsn button.danger{color:var(--dsw-alias-state-error-primary)}.tsn button.link{border:none;background:none;padding:2px;min-height:24px;text-align:left}.tsn .list-button{width:100%;display:flex;align-items:center;justify-content:space-between;gap:8px;text-align:left;margin:3px 0;padding:8px 11px;border-radius:9px;background:var(--dsw-alias-bg-layer-1);overflow-wrap:anywhere}.tsn .list-button.selected{border-color:var(--ts-accent);background:var(--ts-accent-soft);color:var(--dsw-alias-label-primary);box-shadow:inset 3px 0 var(--ts-accent);font-weight:600}.tsn button:focus-visible,.tsn input:focus-visible,.tsn select:focus-visible,.tsn textarea:focus-visible{outline:2px solid var(--ts-accent);outline-offset:2px}
      .tsn label{display:flex;flex-direction:column;gap:5px;font-size:12px;color:var(--dsw-alias-label-secondary);margin:6px 0}.tsn input,.tsn textarea,.tsn select{font:inherit;width:100%;padding:8px 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary)}.tsn textarea{resize:vertical;min-height:92px}.tsn textarea.tsn-compact-ta,.tsn .tsn-compact-ta textarea{min-height:42px;padding:7px 10px}.tsn label.check{display:flex;flex-direction:row;align-items:center}.tsn label.check input{width:auto}.tsn .limits{display:grid;grid-template-columns:repeat(3,minmax(100px,1fr));gap:8px}.tsn .badge{display:inline-flex;align-items:center;gap:4px;padding:2px 9px;border:1px solid var(--dsw-alias-border-l1);border-radius:999px;font-size:11px;font-weight:500;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);white-space:nowrap}.tsn pre{white-space:pre-wrap;overflow-wrap:anywhere;font:inherit;font-size:12px;margin:8px 0}.tsn details{margin:6px 0}.tsn summary{cursor:pointer}.tsn .divider{height:1px;background:var(--dsw-alias-border-l1);margin:12px 0}
      .tsn .canvas-scroll{overflow:auto;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-base);max-height:570px}.tsn .canvas{position:relative;width:1600px;height:900px;background:var(--dsw-alias-bg-base)}.tsn .canvas svg{position:absolute;inset:0;pointer-events:none}.tsn .flow-node{position:absolute;width:180px;min-height:72px;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l2);border-radius:9px;overflow:hidden}.tsn .flow-node.active{border:2px solid var(--ts-accent)}.tsn .flow-node .node-head{display:block;width:100%;border:0;border-radius:0;cursor:grab;touch-action:none;text-align:left;font-weight:600;padding:8px}.tsn .flow-node .node-meta{padding:4px 8px 8px;font-size:11px;color:var(--dsw-alias-label-secondary)}.tsn .edge-row{display:flex;gap:8px;align-items:center;justify-content:space-between;padding:6px 0;border-bottom:1px solid var(--dsw-alias-border-l1)}
      .tsn .board-scroll{overflow:auto}.tsn .board{display:grid;grid-template-columns:repeat(6,minmax(220px,1fr));gap:12px;min-width:1400px}.tsn .column{background:var(--dsw-alias-bg-layer-2);padding:10px;border-radius:10px;min-height:180px}.tsn .task-card{margin:10px 0;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:12px}.tsn .task-card h3{overflow-wrap:anywhere}.tsn .run-node{padding:10px 0;border-bottom:1px solid var(--dsw-alias-border-l1)}.tsn .run-node[data-status=succeeded]{border-left:3px solid var(--dsw-alias-state-success-primary);padding-left:10px}.tsn .run-node[data-status=failed]{border-left:3px solid var(--dsw-alias-state-error-primary);padding-left:10px}.tsn .run-node[data-status=running],.tsn .run-node[data-status=waiting_input]{border-left:3px solid var(--ts-accent);padding-left:10px}.tsn.tsn-dock{padding:6px 2px}.tsn.tsn-dock .dock-card{background:var(--dsw-alias-bg-base);padding:12px 14px;border:1px solid var(--ts-accent-border);border-top:3px solid var(--ts-accent);border-radius:13px;box-shadow:0 6px 22px rgba(15,23,42,0.08)}.tsn.tsn-dock textarea{min-height:52px;padding:8px 10px;border-radius:9px}.tsn.tsn-dock .row>label{flex:1;min-width:150px}
      .tsn .task-board-wrap{overflow-x:auto;padding-bottom:12px}.tsn .task-board{min-width:1240px;grid-template-columns:repeat(6,minmax(200px,1fr));align-items:start}.tsn .task-column{border:1px solid var(--dsw-alias-border-l1);transition:border-color .15s,background .15s;min-height:240px}.tsn .task-column--allowed{border:2px dashed var(--ts-accent)}.tsn .task-column--forbidden{opacity:.55}.tsn .task-card{box-shadow:0 2px 6px rgba(15,23,42,0.05);transition:border-color .15s,box-shadow .15s;padding:10px 11px;border-radius:10px;border-left:3px solid var(--dsw-alias-border-l2)}.tsn .task-card--tone-running{border-left:4px solid var(--ts-accent)}.tsn .task-card--tone-awaiting{border-left:4px solid var(--ts-warn)}.tsn .task-card--tone-problem{border-left:4px solid var(--ts-err)}.tsn .task-card--tone-ok,.tsn .task-card--tone-review,.tsn .task-card--tone-done{border-left:4px solid var(--ts-ok)}.tsn .task-card--tone-stage{border-left:4px solid var(--ts-accent-border)}.tsn .task-card--tone-done{opacity:.9}.tsn .task-card--selected{border:2px solid var(--ts-accent)}.tsn .task-card--pending{opacity:.7}.tsn .task-card-head{display:flex;align-items:center;justify-content:space-between;gap:6px;margin-bottom:4px}.tsn .task-card-head-left{display:flex;align-items:center;gap:4px;min-width:0;flex-wrap:wrap}.tsn .task-status-pill{display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:6px;font-size:11.5px;font-weight:700;line-height:1.35;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.tsn .task-status-pill.is-running{background:var(--ts-accent-soft);border-color:var(--ts-accent-border);color:var(--ts-accent)}.tsn .task-status-pill.is-awaiting{background:var(--ts-warn-soft);border-color:var(--ts-warn-border);color:var(--ts-warn)}.tsn .task-status-pill.is-problem{background:var(--ts-err-soft);border-color:var(--ts-err-border);color:var(--ts-err)}.tsn .task-status-pill.is-ok,.tsn .task-status-pill.is-review,.tsn .task-status-pill.is-done{background:var(--ts-ok-soft);border-color:var(--ts-ok-border);color:var(--ts-ok)}.tsn .task-status-pill.is-stage{background:var(--ts-accent-soft);border-color:var(--ts-accent-border);color:var(--ts-accent)}.tsn .task-card h3{font-size:13.5px;line-height:1.32;margin:2px 0 4px;overflow-wrap:anywhere}.tsn .task-card .badge{max-width:100%;overflow:hidden;text-overflow:ellipsis}.tsn .task-card-summary{display:flex;flex-wrap:wrap;gap:4px;align-items:center}.tsn .task-card-team{display:block;width:100%;font-size:11.5px;color:var(--dsw-alias-label-secondary);margin:1px 0 2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.tsn .task-card-actions{display:flex;flex-wrap:wrap;gap:5px;align-items:center;margin-top:7px}.tsn .task-card-toolbar{display:flex;flex-wrap:wrap;gap:4px;align-items:center;margin-top:5px;padding-top:5px;border-top:1px solid var(--dsw-alias-border-l1)}.tsn .task-card-move{display:inline-flex;align-items:center;margin:0;margin-left:auto}.tsn .task-drag-handle{min-height:22px;height:22px;padding:0 5px;border-radius:5px;border:1px solid transparent;background:transparent;color:var(--dsw-alias-label-secondary);font-size:13px;line-height:1;flex-shrink:0;cursor:grab;touch-action:pan-y}.tsn .task-drag-handle:hover:not(:disabled){border-color:var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2)}.tsn .task-drag-handle:active{cursor:grabbing}.tsn .task-board-notice{min-height:20px}.tsn .run-detail-anchor{scroll-margin-top:16px;border-top:3px solid var(--ts-accent);padding-top:16px}.tsn .run-summary{font-size:15px;font-weight:600}.tsn .ts-plan-review{border:2px solid var(--ts-accent);padding:18px;border-radius:12px;background:var(--dsw-alias-bg-layer-1)}.tsn .ts-plan-review-role{padding:12px;margin:8px 0;border:1px solid var(--dsw-alias-border-l1);border-radius:8px}.tsn .ts-plan-review-actions{display:flex;gap:8px;flex-wrap:wrap}.tsn .ts-plan-review table{width:100%;border-collapse:collapse}.tsn .ts-plan-review td,.tsn .ts-plan-review th{text-align:left;padding:8px;border-bottom:1px solid var(--dsw-alias-border-l1)}
      .tsn .task-board-toolbar{display:flex;gap:12px;align-items:end;flex-wrap:wrap;margin:12px 0}.tsn .task-board-search{flex:2;min-width:200px}.tsn .task-board-team-filter{flex:1;min-width:180px}.tsn .task-board-controls{display:flex;gap:10px;align-items:center;flex-wrap:wrap;width:100%}.tsn .task-board-filters{display:flex;gap:8px;flex-wrap:wrap;margin:10px 0}.tsn .task-board-filter{padding:10px 14px;font-weight:600}.tsn .task-board-filter[aria-pressed=true]{border-color:var(--ts-accent);box-shadow:inset 0 -3px var(--ts-accent)}.tsn .task-board.board{grid-template-columns:none;grid-auto-flow:column;grid-auto-columns:minmax(260px,320px);min-width:0;justify-content:start}.tsn .task-card{cursor:grab}.tsn .task-card button,.tsn .task-card input,.tsn .task-card select,.tsn .task-card summary{cursor:pointer}.tsn .task-card-primary{width:auto;flex:1 1 auto;min-height:27px;padding:3px 10px;margin-top:0;font-size:12px;border-radius:7px}.tsn button.tsn-card-step-btn{min-height:27px;padding:3px 9px;font-size:12px;font-weight:600;border-radius:7px;background:var(--ts-accent-soft);border-color:var(--ts-accent-border);color:var(--ts-accent)}.tsn button.tsn-card-step-btn:hover:not(:disabled){background:var(--ts-accent);color:#fff}.tsn button.tsn-card-chip-btn{min-height:24px;height:24px;padding:1px 7px;font-size:11.5px;font-weight:500;border-radius:6px;background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l2)}.tsn select.tsn-card-move-select{width:auto;max-width:116px;height:24px;padding:1px 6px;font-size:11.5px;border-radius:6px;background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary)}.tsn .task-card-secondary{margin:5px 0 0}.tsn .task-card-secondary summary{font-size:11.5px;color:var(--dsw-alias-label-secondary)}.tsn .task-board-empty{padding:24px;border:1px dashed var(--dsw-alias-border-l2);border-radius:10px}.tsn .task-board-columns-panel{margin:12px 0 0}.tsn .task-board-col-row{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 9px;border-radius:8px;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);flex-wrap:wrap}.tsn .tsn-col-title-input{width:150px;max-width:150px;min-height:26px;padding:3px 8px;font-size:12px}.tsn .task-column-title--draggable{cursor:grab}.tsn .task-column--reorder-target{outline:2px dashed var(--ts-accent);outline-offset:-3px}.tsn .task-board-hidden-toggle{border-color:var(--ts-warn-border);background:var(--ts-warn-soft);color:var(--ts-warn);font-weight:600}.tsn .task-board-columns-btn[aria-pressed=true]{border-color:var(--ts-accent);color:var(--ts-accent);background:var(--ts-accent-soft)}.tsn .task-board-archive-toggle[aria-pressed=true]{border-color:var(--ts-warn-border);color:var(--ts-warn);background:var(--ts-warn-soft)}.tsn .task-card--archived{opacity:.6}.tsn .tsn-archive-days-input{width:90px;max-width:90px;min-height:26px;padding:3px 8px;font-size:12px}.tsn .detail-drawer-backdrop{position:fixed;inset:0;background:#0005;z-index:1000;display:flex;justify-content:flex-end}.tsn .detail-drawer{width:min(760px,94vw);height:100%;background:var(--dsw-alias-bg-base);box-shadow:-12px 0 40px #0002;display:flex;flex-direction:column;min-width:0}.tsn .detail-drawer-header{display:flex;gap:16px;align-items:center;justify-content:space-between;flex-shrink:0;padding:18px 22px;border-bottom:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1)}.tsn .detail-drawer-title{margin:0;font-size:18px}.tsn .detail-drawer-body{overflow:auto;overscroll-behavior:contain;padding:20px 20px 32px;flex:1}.tsn .detail-drawer-body>.card{border:0;padding:0;box-shadow:none;border-radius:0}.tsn [data-details-tab="messages"]{padding-bottom:18px}.tsn .team-save-bar{display:flex;gap:10px;justify-content:space-between;align-items:center;flex-wrap:wrap;background:var(--dsw-alias-bg-base);border:1px solid var(--ts-accent-border);border-radius:12px;padding:10px 14px;box-shadow:0 -12px 0 0 var(--dsw-alias-bg-layer-2),0 4px 14px rgba(15,23,42,0.10)}.tsn .team-editor-grid{display:grid;grid-template-columns:230px minmax(0,1fr);gap:16px}.tsn .team-roster{display:flex;flex-direction:column;gap:8px}.tsn .team-member{width:100%;text-align:left;padding:12px;display:flex;flex-direction:column;gap:5px;overflow-wrap:anywhere}.tsn .team-editor-fields{border:0;padding:0;min-width:0;margin:0}.tsn .team-member-editor{min-width:0}.tsn .team-limits .limits{display:grid;grid-template-columns:repeat(auto-fill,minmax(190px,1fr));gap:12px}.tsn .team-prompt textarea{min-height:240px}.tsn select option{background:var(--dsw-alias-bg-base,Canvas);color:var(--dsw-alias-label-primary,CanvasText)}.tsn-preset-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px}.tsn-preset-card{display:flex;flex-direction:column;align-items:flex-start;gap:4px;text-align:left;padding:10px 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-layer-1);min-height:0}.tsn-preset-card:hover{border-color:var(--ts-accent)}.tsn-stage-card{border-left:3px solid rgba(37,99,235,0.45);padding:12px 15px}.tsn-stage-card.expanded{border-color:var(--ts-accent-border);border-left:3px solid var(--ts-accent)}.tsn-stage-head{gap:8px;align-items:center}.tsn-stage-num{display:inline-flex;align-items:center;justify-content:center;min-width:22px;height:22px;padding:0 6px;border-radius:999px;font-size:11px;font-weight:700;background:var(--ts-accent);color:#fff}.tsn-stage-connector{display:flex;align-items:center;gap:8px;margin:-4px 0 -4px 24px;padding:6px 0 6px 14px;border-left:2px dashed var(--ts-accent-border);font-size:12px;color:var(--dsw-alias-label-secondary)}.tsn-grid-3{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:10px}.tsn-callout{padding:10px 12px;border:1px dashed var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-2)}.tsn .badge-ok{border-color:var(--ts-ok-border);background:var(--ts-ok-soft);color:var(--ts-ok)}.tsn .badge-info{border-color:var(--ts-accent-border);background:var(--ts-accent-soft);color:var(--ts-accent)}.tsn .badge-warn{border-color:var(--ts-warn-border);background:var(--ts-warn-soft);color:var(--ts-warn)}.tsn .badge-danger{border-color:var(--ts-err-border);background:var(--ts-err-soft);color:var(--ts-err)}.tsn .tsn-preset-card.active{border:1.5px solid var(--ts-accent);background:var(--ts-accent-soft)}.tsn .tsn-role-matrix{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}.tsn .team-member.tsn-role-card{display:flex;flex-direction:column;gap:8px;align-items:stretch;padding:13px;border-radius:12px;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l2);transition:all .15s}.tsn .team-member.tsn-role-card.active{border:1.5px solid var(--ts-accent);background:var(--ts-accent-soft);box-shadow:0 0 0 3px rgba(37,99,235,0.10)}.tsn-tool-pills{display:flex;gap:5px;flex-wrap:wrap}.tsn-tool-pill{padding:2px 8px;border-radius:6px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-base);font-size:11px;color:var(--dsw-alias-label-secondary)}.tsn-tool-pill.on{border-color:var(--ts-ok-border);background:var(--ts-ok-soft);color:var(--ts-ok);font-weight:600}.tsn-tool-pill.warn{border-color:var(--ts-warn-border);background:var(--ts-warn-soft);color:var(--ts-warn);font-weight:600}.tsn-role-prompt-preview{font-size:12px;line-height:1.45;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:7px 10px;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden;max-height:calc(1.45em * 3 + 15px)}.tsn-policy-quota-bar{display:grid;grid-template-columns:minmax(220px,1.2fr) minmax(0,2fr);gap:14px;align-items:center}.tsn-quota-pills{display:grid;grid-template-columns:repeat(4,minmax(90px,1fr));gap:8px}.tsn-limit-pill{background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:9px;padding:8px 10px}.tsn-limit-pill span{display:block;font-size:11px;color:var(--dsw-alias-label-secondary)}.tsn-limit-pill strong{font-size:13px}.tsn-pill-bar{display:flex;flex-wrap:wrap;gap:6px;align-items:center}.tsn select.tsn-pill-select{width:auto;max-width:250px;height:30px;padding:3px 11px;border-radius:999px;font-size:12px;font-weight:600;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-primary)}.tsn select.tsn-pill-select.accent{background:var(--ts-accent-soft);border-color:var(--ts-accent-border);color:var(--ts-accent)}.tsn button.tsn-pill-btn{min-height:30px;padding:3px 11px;border-radius:999px;font-size:12px;font-weight:600}.tsn-criteria-inline{display:flex;align-items:center;gap:8px;padding:6px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-1);font-size:12px}.tsn .tsn-criteria-inline input{width:auto;border:0;padding:2px 4px;background:transparent;flex:1;min-width:120px}.tsn-triage-card{background:var(--dsw-alias-bg-layer-1);border:1px solid var(--ts-accent-border);border-left:3px solid var(--ts-accent);border-radius:10px;padding:10px 12px;display:flex;flex-direction:column;gap:7px}.tsn-triage-card.row,.tsn [data-dock-git-bar]{flex-direction:row;align-items:center;flex-wrap:wrap}.tsn-triage-card.warn{border-color:var(--ts-warn-border);border-left-color:var(--ts-warn);background:rgba(245,158,11,0.08)}.tsn-triage-card.err{border-color:var(--ts-err-border);border-left-color:var(--ts-err);background:var(--ts-err-soft)}.tsn-triage-card.ok{border-color:var(--ts-ok-border);border-left-color:var(--ts-ok);background:rgba(16,185,129,0.07)}.tsn-linked-task{border-left:4px solid var(--ts-accent);background:var(--ts-accent-soft)}.tsn-linked-task.ok{border-left-color:var(--ts-ok);background:var(--ts-ok-soft)}.tsn-coord-mode-bar{border-left:3px solid var(--ts-accent)}.tsn-unified-role-editor{border-top:2px solid var(--ts-accent)}.tsn button.tsn-tool-toggle{min-height:28px;padding:3px 10px;border-radius:999px;font-size:11.5px;font-weight:600;background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary)}.tsn button.tsn-tool-toggle.on{border-color:var(--ts-ok-border);background:var(--ts-ok-soft);color:var(--ts-ok)}.tsn button.tsn-tool-toggle.warn{border-color:var(--ts-warn-border);background:var(--ts-warn-soft);color:var(--ts-warn)}.tsn .team-prompt-unified textarea{min-height:150px}
      [data-composer-dock]:has(.tsn-dock[data-dock-open="true"]){flex-wrap:wrap;justify-content:flex-start;width:100%}
      .tsn.tsn-dock[data-dock-open="true"]{width:100%;max-width:100%;min-width:0}
      .tsn.tsn-dock[data-dock-open="true"] .dock-card{max-height:min(58dvh,480px);overflow-y:auto;overscroll-behavior:contain}
      @container tsn-page (max-width:960px){.tsn .grid,.tsn .team-editor-grid,.tsn .workspace,.tsn .editor-grid{grid-template-columns:1fr}.tsn .helper{position:static;max-height:none}.tsn .tsn-role-matrix,.tsn .tsn-preset-grid{grid-template-columns:1fr}.tsn-policy-quota-bar{grid-template-columns:1fr}}
      @container tsn-page (max-width:768px){.tsn .task-board.board{grid-auto-flow:row;grid-template-columns:minmax(0,1fr);justify-content:stretch}.tsn .task-board-wrap{overflow-x:visible}}
      @media(max-width:850px){.tsn-policy-quota-bar{grid-template-columns:1fr}}@media(max-width:768px){.tsn .task-board.board{grid-auto-flow:row;grid-template-columns:minmax(0,1fr);justify-content:stretch}.tsn .task-board-wrap{overflow-x:visible}.tsn .detail-drawer{width:100vw}.tsn .team-editor-grid{grid-template-columns:1fr}.tsn .team-roster{flex-direction:row;overflow:auto}.tsn .team-member{min-width:180px}.tsn-quota-pills{grid-template-columns:repeat(2,1fr)}.tsn-preset-grid,.tsn .tsn-role-matrix{grid-template-columns:1fr}}@media(max-width:640px){.tsn.tsn-dock[data-dock-open="true"] .dock-card{max-height:min(50dvh,360px);padding:10px}.tsn.tsn-dock .row>label{min-width:0}.tsn.tsn-dock select.tsn-pill-select{max-width:100%}}
      .tsn .tsn-quick-add-form{display:flex;gap:8px;align-items:center;margin:8px 0}.tsn .tsn-quick-add-input{flex:1;min-width:160px}.tsn .tsn-quick-add-submit{width:auto;flex-shrink:0}
      .tsn .tsn-undo-toast{display:flex;gap:10px;align-items:center;justify-content:space-between;padding:8px 12px;margin:8px 0;border-radius:10px;background:var(--ts-warn-soft);border:1px solid var(--ts-warn-border);color:var(--dsw-alias-label-primary)}
      .tsn .tsn-confirm-backdrop{position:fixed;inset:0;background:rgba(0,0,0,0.48);z-index:2000;display:flex;align-items:center;justify-content:center;padding:16px}
      .tsn .tsn-confirm-dialog{width:min(460px,94vw);background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l2);border-radius:14px;padding:18px;box-shadow:0 12px 36px rgba(0,0,0,0.30)}
      .tsn .task-board--compact .task-card{padding:7px 9px;margin:6px 0}.tsn .task-board--compact .task-card h3{font-size:12.5px}.tsn .task-board--compact .task-card-summary{gap:3px}
      .tsn .tsn-library-row{display:flex;gap:4px;align-items:center;margin:3px 0}.tsn .tsn-library-row .list-button{margin:0;flex:1;min-width:0}.tsn .tsn-library-icon-btn{min-height:30px;padding:4px 7px;flex-shrink:0}
      .tsn .canvas-scroll{max-width:100%}.tsn [data-sse-status],.tsn [data-dock-sse-status]{font-weight:600}
      @media(max-width:1100px){.tsn .workspace,.tsn .editor-grid{grid-template-columns:1fr}.tsn .helper{position:static;max-height:none}}@media(max-width:750px){.tsn-page{padding:14px}.tsn .grid{grid-template-columns:1fr}.tsn .limits{grid-template-columns:repeat(2,minmax(100px,1fr))}}@media(max-width:600px){.tsn header.card.row.between{gap:8px}.tsn .tsn-quick-add-form{flex-direction:column;align-items:stretch}}
    `;
			const clone = (value) => JSON.parse(JSON.stringify(value));
			const pretty = (value) => typeof value === "string" ? value : JSON.stringify(value, null, 2);
			const identifier = (prefix) => `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
			async function call(action, input = {}, options = {}) {
				const timeoutMs = Number.isFinite(options?.timeoutMs) ? options.timeoutMs : 2e4;
				const ctrl = typeof AbortController === "function" ? new AbortController() : null;
				let timer = null;
				const onCallerAbort = () => ctrl?.abort();
				if (ctrl && options?.signal) if (options.signal.aborted) ctrl.abort();
				else options.signal.addEventListener?.("abort", onCallerAbort, { once: true });
				if (ctrl && timeoutMs > 0) {
					timer = setTimeout(() => ctrl.abort(), timeoutMs);
					timer.unref?.();
				}
				try {
					const signal = ctrl ? ctrl.signal : options?.signal;
					const response = await fetch("/team-studio/api", {
						method: "POST",
						credentials: "same-origin",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({
							action,
							input
						}),
						...signal ? { signal } : {}
					});
					const body = await response.json().catch(() => null);
					if (!response.ok || !body?.ok) {
						const err = new Error(body?.error ?? `HTTP ${response.status}`);
						if (body?.code) err.code = body.code;
						if (Array.isArray(body?.issues)) err.issues = body.issues;
						throw err;
					}
					return body.value;
				} finally {
					if (timer) clearTimeout(timer);
					if (options?.signal) options.signal.removeEventListener?.("abort", onCallerAbort);
				}
			}
			function Icon({ size = 20 }) {
				return h("svg", {
					width: size,
					height: size,
					viewBox: "0 0 24 24",
					fill: "none",
					stroke: "currentColor",
					strokeWidth: 1.6,
					"aria-hidden": true
				}, h("circle", {
					cx: 12,
					cy: 5,
					r: 2.5
				}), h("circle", {
					cx: 5,
					cy: 18,
					r: 2.5
				}), h("circle", {
					cx: 19,
					cy: 18,
					r: 2.5
				}), h("path", { d: "M10.8 7.3 6.2 15.7M13.2 7.3l4.6 8.4M7.5 18h9" }));
			}
			return {
				inject: ["slots", "locale"],
				apply(ctx) {
					ctx.effect(() => ctx.locale.register(NS, "ru", ru));
					ctx.effect(() => ctx.locale.register(NS, "en", en));
					const t = ctx.locale.bind(NS);
					const PlanReview = createPlanReview({
						React,
						h,
						t
					});
					const TaskBoard = createTaskBoard({
						React,
						h,
						t,
						status: (value) => t(`status_${value}`),
						humanError: (error) => humanError(error)
					});
					const bounded = (value) => {
						const output = pretty(value) ?? "";
						return output.length > 32e3 ? `${output.slice(0, 32e3)}\n\n${t("truncated")}` : output;
					};
					const useLocale = () => React.useSyncExternalStore((fn) => ctx.locale.subscribe(fn), () => ctx.locale.getSnapshot());
					const status = (value) => t(`status_${value}`) === `status_${value}` ? value : t(`status_${value}`);
					function useStudioChanges(callback, enabled = true, options = {}) {
						const latest = React.useRef(callback);
						latest.current = callback;
						const [syncState, setSyncState] = React.useState({
							status: enabled ? "connecting" : "idle",
							lastSyncedAt: null,
							lastError: null
						});
						const pollMs = Math.max(1e3, Number(options?.pollIntervalMs ?? 5e3) || 5e3);
						React.useEffect(() => {
							if (!enabled) {
								setSyncState((prev) => ({
									...prev,
									status: "idle"
								}));
								return;
							}
							let live = true;
							let queued = false;
							let inFlight = false;
							let dirty = false;
							let source = null;
							let retryTimer = null;
							let pollTimer = null;
							let retryDelay = 1500;
							let sseConnected = false;
							let pollingActive = false;
							const CLOSED_STATE = window.EventSource?.CLOSED ?? 2;
							const startPolling = () => {
								if (!live || pollTimer) return;
								pollingActive = true;
								pollTimer = setInterval(schedule, pollMs);
							};
							const stopPolling = () => {
								pollingActive = false;
								if (pollTimer) {
									clearInterval(pollTimer);
									pollTimer = null;
								}
							};
							const schedule = () => {
								if (!live) return;
								dirty = true;
								if (queued || inFlight) return;
								queued = true;
								Promise.resolve().then(async () => {
									queued = false;
									if (!live || !dirty) return;
									dirty = false;
									inFlight = true;
									try {
										await latest.current();
										if (live) {
											const syncedAt = Date.now();
											setSyncState((prev) => ({
												status: sseConnected ? "connected" : pollingActive ? "polling" : prev.status === "error" ? "connected" : prev.status,
												lastSyncedAt: syncedAt,
												lastError: null
											}));
										}
									} catch (err) {
										if (live) setSyncState((prev) => ({
											...prev,
											status: "error",
											lastError: String((err?.message ?? err) || "Sync failed")
										}));
									} finally {
										inFlight = false;
										if (live && dirty) schedule();
									}
								});
							};
							const connect = () => {
								if (!live) return;
								if (typeof window.EventSource !== "function") {
									setSyncState((prev) => ({
										...prev,
										status: "polling"
									}));
									startPolling();
									return;
								}
								try {
									source = new window.EventSource("/team-studio/events", { withCredentials: true });
									source.addEventListener("studio-change", schedule);
									source.onopen = () => {
										if (!live) return;
										sseConnected = true;
										retryDelay = 1500;
										stopPolling();
										setSyncState((prev) => ({
											...prev,
											status: "connected",
											lastError: null
										}));
										schedule();
									};
									source.onerror = () => {
										if (!live) return;
										sseConnected = false;
										startPolling();
										setSyncState((prev) => ({
											...prev,
											status: "reconnecting"
										}));
										if (source && source.readyState === CLOSED_STATE) {
											source.removeEventListener("studio-change", schedule);
											source.close();
											source = null;
											const delay = retryDelay;
											retryDelay = Math.min(15e3, Math.round(retryDelay * 1.8));
											retryTimer = setTimeout(connect, delay);
										}
									};
								} catch {
									sseConnected = false;
									setSyncState((prev) => ({
										...prev,
										status: "polling"
									}));
									startPolling();
								}
							};
							connect();
							return () => {
								live = false;
								stopPolling();
								if (retryTimer) clearTimeout(retryTimer);
								if (source) {
									source.removeEventListener("studio-change", schedule);
									source.close();
								}
							};
						}, [enabled, pollMs]);
						return {
							...syncState,
							markSynced: () => setSyncState((prev) => ({
								...prev,
								lastSyncedAt: Date.now(),
								lastError: null
							}))
						};
					}
					function button(label, onClick, options = {}) {
						return h("button", {
							type: "button",
							onClick,
							...options
						}, label);
					}
					function field(label, value, onChange, options = {}) {
						return h("label", null, label, h("input", {
							value: value ?? "",
							onChange: (event) => onChange(options.type === "number" ? Number(event.target.value) : event.target.value),
							...options
						}));
					}
					function area(label, value, onChange, options = {}) {
						return h("label", null, label, h("textarea", {
							value: value ?? "",
							onChange: (event) => onChange(event.target.value),
							...options
						}));
					}
					function choose(label, value, options, onChange, emptyLabel = t("select")) {
						const hasEmptyOption = options.some((option) => option.value === "");
						return h("label", null, label, h("select", {
							value: value ?? "",
							onChange: (event) => onChange(event.target.value)
						}, !hasEmptyOption && h("option", { value: "" }, emptyLabel), ...options.map((option) => h("option", {
							key: option.value,
							value: option.value
						}, option.label))));
					}
					function ListField({ label, values, onChange }) {
						const encoded = values.join(", ");
						const [draft, setDraft] = React.useState(encoded);
						React.useEffect(() => {
							setDraft(encoded);
						}, [encoded]);
						return field(label, draft, setDraft, { onBlur: () => onChange(draft.split(",").map((part) => part.trim()).filter(Boolean)) });
					}
					function JsonField({ label, value, onChange, onError }) {
						const encoded = JSON.stringify(value ?? null, null, 2);
						const [draft, setDraft] = React.useState(encoded);
						React.useEffect(() => {
							setDraft(encoded);
						}, [encoded]);
						return area(label, draft, setDraft, { onBlur: () => {
							try {
								onChange(JSON.parse(draft));
							} catch {
								onError(t("invalidJson"));
							}
						} });
					}
					function routes(data) {
						return (data.models ?? []).flatMap((provider) => (provider.models ?? []).map((model) => ({
							provider: provider.id,
							model: model.id,
							label: `${provider.name ?? provider.id}: ${model.name ?? model.id}`,
							reasoning: model.reasoning
						})));
					}
					function freshTeam(data) {
						const isRuLocale = t("lead") === "Координатор";
						const all = routes(data);
						const usable = all.filter((route) => route.provider !== "deepseek-account");
						const pool = usable.length ? usable : all;
						const lead = pool.find((route) => route.provider === "openai-codex") ?? pool[0] ?? {
							provider: "",
							model: ""
						};
						const worker = pool.find((route) => route.provider === "zai-coding-cn") ?? lead;
						const routeOnly = (value) => ({
							provider: value.provider,
							model: value.model
						});
						return {
							name: "",
							coordinatorMode: "orchestrator",
							coordinator: {
								name: "lead",
								title: isRuLocale ? "Тимлид-оркестратор" : "Orchestrator lead",
								...routeOnly(lead),
								prompt: isRuLocale ? "Декомпозируй задачу, проверяй этапы и синтезируй итоговый результат." : "Decompose the task, review stages, and synthesize the final result.",
								tools: [
									"read",
									"glob",
									"grep"
								]
							},
							roles: [{
								name: "analyst",
								title: isRuLocale ? "Аналитик" : "Analyst",
								...routeOnly(worker),
								prompt: isRuLocale ? "Изучи задачу и проект, составь план и список затронутых файлов." : "Inspect the task and project, prepare a plan and list affected files.",
								tools: [
									"read",
									"glob",
									"grep"
								]
							}, {
								name: "reviewer",
								title: isRuLocale ? "Ревьюер" : "Reviewer",
								...routeOnly(worker),
								prompt: isRuLocale ? "Проверь полноту решения, тесты и соответствие критериям приёмки." : "Verify solution completeness, tests, and acceptance criteria compliance.",
								tools: [
									"read",
									"glob",
									"grep"
								]
							}],
							limits: {
								maxSteps: 60,
								timeoutSeconds: 600,
								maxMessages: 40,
								maxParallel: 3,
								maxAttempts: 2,
								maxTokens: 8192,
								maxTotalTokens: 25e4
							},
							policy: { mode: "analysis" }
						};
					}
					function freshWorkflow() {
						const isRuLocale = t("lead") === "Координатор";
						return {
							...compileStagesToWorkflow({ name: "" }, BUILTIN_PIPELINES[0].stages.map((st) => ({
								...st,
								title: localizedStageTitle(st, isRuLocale),
								prompt: localizedStagePrompt(st, isRuLocale)
							}))),
							name: ""
						};
					}
					function compareTeamRevs(a, b) {
						const aSmoke = isSmokeFixture(a) ? 1 : 0;
						const bSmoke = isSmokeFixture(b) ? 1 : 0;
						if (aSmoke !== bSmoke) return aSmoke - bSmoke;
						return Number(b.revision ?? 0) - Number(a.revision ?? 0);
					}
					const PRESET_ORDER = [
						"preset:quick",
						"preset:feature",
						"preset:council"
					];
					function compareWorkflowRevs(a, b) {
						const aPreset = presetIdForDraftId(a?.draftId);
						const bPreset = presetIdForDraftId(b?.draftId);
						const aIdx = aPreset ? PRESET_ORDER.indexOf(aPreset) : 99;
						const bIdx = bPreset ? PRESET_ORDER.indexOf(bPreset) : 99;
						if (aIdx !== bIdx) return aIdx - bIdx;
						return Number(b?.revision ?? 0) - Number(a?.revision ?? 0);
					}
					function revisions(data, kind) {
						const list = ((kind === "team" ? data.teamRevisions : data.workflowRevisions) ?? []).filter((record) => !record?.archived);
						if (kind === "team") return [...list].sort(compareTeamRevs);
						return list.filter((record) => record?.draftId !== "builtin-self-test-flow").sort(compareWorkflowRevs);
					}
					function mapPipelineToWorkflowRevisionId(pipelineOrRevId, workflowRevs) {
						const pid = String(pipelineOrRevId ?? "").trim();
						if (!pid) return "";
						const list = workflowRevs ?? [];
						const exact = list.find((r) => r.id === pid || r.draftId === pid);
						if (exact) return exact.id;
						const builtinDraft = builtinDraftIdForPreset(pid);
						if (builtinDraft) {
							const match = list.filter((r) => r.draftId === builtinDraft).sort((a, b) => Number(b.revision ?? 0) - Number(a.revision ?? 0))[0];
							if (match) return match.id;
						}
						return "";
					}
					function renderStageChain({ pipelineId, workflowRevisionId, workflowRevisions, teamObj, onCustomize }) {
						const selectedRev = workflowRevisionId ? (workflowRevisions ?? []).find((r) => r.id === workflowRevisionId) : null;
						const preset = !selectedRev && pipelineId ? BUILTIN_PIPELINES.find((p) => p.id === pipelineId) : null;
						const stages = selectedRev ? extractStagesFromWorkflow(selectedRev.workflow) : preset ? preset.stages : BUILTIN_PIPELINES[0].stages;
						if (!stages?.length) return null;
						const roleLabel = (st) => {
							if (!teamObj) return st.mode === "parallel" && Array.isArray(st.roles) && st.roles.length > 1 ? st.roles.join(" + ") : st.role || "executor";
							if (st.mode === "parallel" && Array.isArray(st.roles) && st.roles.length > 1) return st.roles.map((r) => resolveRoleForStage(r, teamObj, { preferWrite: !st.readOnly })).join(" + ");
							return resolveRoleForStage(st.role, teamObj, { preferWrite: !st.readOnly });
						};
						return h("div", {
							className: "row",
							"data-stage-chain": "true",
							style: {
								gap: "6px",
								padding: "5px 8px",
								borderRadius: "8px",
								background: "var(--dsw-alias-bg-layer-1)",
								border: "1px solid var(--dsw-alias-border-l1)",
								fontSize: "11.5px",
								flexWrap: "wrap"
							}
						}, ...stages.flatMap((st, idx) => {
							const gateTag = st.gate === "human" ? " · ✋" : st.gate === "lead" ? " · 🛡" : "";
							const checkTag = String(st.checkCommand ?? "").trim() ? " · ⚙" : "";
							const roTag = st.readOnly ? " · RO" : "";
							const stTitle = localizedStageTitle(st, t("lead") === "Координатор");
							const stPrompt = localizedStagePrompt(st, t("lead") === "Координатор");
							const pill = h("span", {
								key: st.id || idx,
								className: `badge ${st.readOnly ? "badge-info" : ""}`,
								title: st.checkCommand ? `${stPrompt || stTitle}\n⚙ ${st.checkCommand}` : stPrompt || stTitle
							}, `${idx + 1}. ${stTitle} (${roleLabel(st)}${roTag}${checkTag}${gateTag})`);
							return idx > 0 ? [h("span", {
								key: `arr-${idx}`,
								className: "muted"
							}, "→"), pill] : [pill];
						}), typeof onCustomize === "function" && button(t("stagePreviewConfigure"), onCustomize, {
							className: "tsn-pill-btn",
							style: { marginLeft: "auto" }
						}));
					}
					function revisionOptions(data, kind) {
						const isRuLocale = t("lead") === "Координатор";
						return revisions(data, kind).map((record) => {
							const obj = kind === "team" ? record.team : record.workflow;
							const displayName = kind === "workflow" ? localizedPipelineName({
								id: record.draftId || record.id,
								name: obj?.name
							}, isRuLocale) : obj?.name || t("unnamedTeam");
							return {
								value: record.id,
								label: `${displayName} · v${record.revision}`,
								title: record.id
							};
						});
					}
					function shortRevisionOptions(data, kind) {
						const isRuLocale = t("lead") === "Координатор";
						return revisions(data, kind).map((record) => {
							const obj = kind === "team" ? record.team : record.workflow;
							const displayName = kind === "workflow" ? localizedPipelineName({
								id: record.draftId || record.id,
								name: obj?.name
							}, isRuLocale) : obj?.name || t("unnamedTeam");
							return {
								value: record.id,
								label: `${displayName} · v${record.revision}`
							};
						});
					}
					function DefinitionLifecycle({ data, record, kind }) {
						const [selectedId, setSelectedId] = React.useState("");
						const available = revisions(data, kind).filter((value) => value.draftId === record.id).sort((a, b) => b.revision - a.revision);
						const published = available.find((value) => value.id === selectedId) ?? available[0];
						const view = buildDefinitionView(record, published);
						return h("div", {
							className: "stack",
							"data-definition-kind": kind
						}, h("span", { className: "badge" }, `${t("draftRevision")}${view.draft?.revision ?? 0}`), available.length ? choose(t("publishedSnapshot"), published.id, available.map((value) => ({
							value: value.id,
							label: `${t("publishedRevision")}${value.revision}`
						})), setSelectedId) : h("p", { className: "small muted" }, t("noPublishedRevision")), view.published && h("div", { className: "small muted" }, h("p", null, `${t("publishedRevision")}${view.published.revision}`), h("code", null, view.published.hash || t("hashUnavailable")), h("details", null, h("summary", null, t("publishedSnapshot")), h("pre", null, bounded(published.team ?? published.workflow)))));
					}
					const DOCK_DRAFT_PREFIX = "teamStudio.dockDraft.";
					const DRAFT_CTX_PREFIX = "teamStudio.draftContext.";
					const storageGetJson = (key) => {
						try {
							const raw = window.localStorage.getItem(key);
							return raw ? JSON.parse(raw) : null;
						} catch {
							return null;
						}
					};
					const storageSetJson = (key, value) => {
						try {
							if (value === null || value === void 0) window.localStorage.removeItem(key);
							else window.localStorage.setItem(key, JSON.stringify(value));
							return {
								ok: true,
								error: null
							};
						} catch (error) {
							return {
								ok: false,
								error
							};
						}
					};
					const readDockDraft = (sid) => storageGetJson(`${DOCK_DRAFT_PREFIX}${sid || "__default__"}`);
					const writeDockDraft = (sid, value) => storageSetJson(`${DOCK_DRAFT_PREFIX}${sid || "__default__"}`, value);
					const clearDockDraft = (sid) => storageSetJson(`${DOCK_DRAFT_PREFIX}${sid || "__default__"}`, null);
					const readDraftContext = (draftId) => draftId ? storageGetJson(`${DRAFT_CTX_PREFIX}${draftId}`) : null;
					const writeDraftContext = (draftId, value) => {
						if (draftId) storageSetJson(`${DRAFT_CTX_PREFIX}${draftId}`, value);
					};
					const clearDraftContext = (draftId) => {
						if (draftId) storageSetJson(`${DRAFT_CTX_PREFIX}${draftId}`, null);
					};
					function freshItem(data) {
						return {
							title: "",
							description: "",
							criteria: "",
							cwd: data?.workspaces?.[0]?.path ?? "",
							teamRevisionId: revisionOptions(data, "team")[0]?.value ?? null,
							pendingTeamDraftId: "",
							workflowRevisionId: "",
							context: {
								text: "",
								files: []
							},
							priority: 5
						};
					}
					function cleanItem(item) {
						const teamRevisionId = item.teamRevisionId || null;
						const cleanCmd = String(item.git?.cleanupCommand ?? "").trim();
						const rawCleanTimeout = item.git?.cleanupTimeoutSeconds;
						const parsedCleanTimeout = rawCleanTimeout !== void 0 && rawCleanTimeout !== null && rawCleanTimeout !== "" ? Number(rawCleanTimeout) : NaN;
						const gitCfg = item.git?.enabled ? {
							enabled: true,
							...String(item.git.repoRoot || item.cwd || "").trim() ? { repoRoot: String(item.git.repoRoot || item.cwd || "").trim() } : {},
							...String(item.git.baseRef ?? "").trim() ? { baseRef: String(item.git.baseRef).trim() } : {},
							...String(item.git.branch ?? "").trim() ? { branch: String(item.git.branch).trim() } : {},
							...String(item.git.worktreeBaseDir ?? "").trim() ? { worktreeBaseDir: String(item.git.worktreeBaseDir).trim() } : {},
							autoCommit: item.git.autoCommit !== false,
							cleanupOnDone: item.git.cleanupOnDone !== false,
							...cleanCmd ? { cleanupCommand: cleanCmd } : {},
							...cleanCmd && Number.isFinite(parsedCleanTimeout) && parsedCleanTimeout > 0 ? { cleanupTimeoutSeconds: Math.max(5, Math.min(600, Math.trunc(parsedCleanTimeout))) } : {}
						} : null;
						return {
							title: item.title,
							description: item.description,
							criteria: item.criteria,
							cwd: item.cwd,
							teamRevisionId,
							...!teamRevisionId && item.pendingTeamDraftId ? { pendingTeamDraftId: item.pendingTeamDraftId } : {},
							...item.workflowRevisionId ? { workflowRevisionId: item.workflowRevisionId } : {},
							...item.originSessionId ? { originSessionId: item.originSessionId } : {},
							...gitCfg ? { git: gitCfg } : {},
							context: item.context ?? {
								text: "",
								files: []
							},
							priority: item.priority ?? 5
						};
					}
					const ITEM_SERVICE_RE = /^\s*\[(?:self-test|помощник|e5 smoke)\]/i;
					function normalizeClientPath(raw) {
						const s = String(raw ?? "").trim().replace(/[\\/]+$/, "").replace(/\\/g, "/");
						return /^[A-Za-z]:/.test(s) ? s.toLowerCase() : s;
					}
					function collectWorkspaceChoices(workspaces = [], items = []) {
						const seen = /* @__PURE__ */ new Set();
						const out = [];
						const add = (entry) => {
							const p = String(entry?.path ?? "").trim();
							const key = normalizeClientPath(p);
							if (!key || seen.has(key)) return;
							seen.add(key);
							const base = p.split(/[\\/]/).filter(Boolean).at(-1) || p;
							out.push({
								id: String(entry.id ?? key),
								title: String(entry.title || base),
								path: p,
								source: entry.source || "workspace"
							});
						};
						for (const ws of workspaces ?? []) add(ws);
						const recent = [...items ?? []].filter((it) => !ITEM_SERVICE_RE.test(it.title ?? "") && it.cwd).sort((a, b) => Number(b.updatedAt ?? 0) - Number(a.updatedAt ?? 0));
						for (const it of recent) add({
							id: `recent:${it.cwd}`,
							title: it.cwd.split(/[\\/]/).filter(Boolean).at(-1) || it.cwd,
							path: it.cwd,
							source: "recent"
						});
						return out;
					}
					function prefillItemFrom(source, data) {
						const revs = data?.teamRevisions ?? [];
						const wfRevs = data?.workflowRevisions ?? [];
						let teamRevisionId = source?.teamRevisionId ?? "";
						if (teamRevisionId && !revs.some((r) => r.id === teamRevisionId)) {
							const oldName = source?.teamName || "";
							teamRevisionId = (oldName ? revs.find((r) => r.team?.name === oldName) : null)?.id ?? revisionOptions(data, "team")[0]?.value ?? null;
						}
						if (!teamRevisionId && source?.teamRevisionId === void 0) teamRevisionId = revisionOptions(data, "team")[0]?.value ?? null;
						const workflowRevisionId = source?.workflowRevisionId && wfRevs.some((r) => r.id === source.workflowRevisionId) ? source.workflowRevisionId : "";
						return {
							title: String(source?.title ?? ""),
							description: String(source?.description ?? ""),
							criteria: String(source?.criteria ?? ""),
							cwd: String(source?.git?.repoRoot || source?.cwd || data?.workspaces?.[0]?.path || ""),
							teamRevisionId: teamRevisionId || null,
							pendingTeamDraftId: "",
							workflowRevisionId,
							...source?.git?.enabled ? { git: {
								...clone(source.git),
								branch: ""
							} } : {},
							context: clone(source?.context ?? {
								text: "",
								files: []
							}),
							priority: Number.isSafeInteger(source?.priority) ? source.priority : 5
						};
					}
					function WorkspacePickerField({ value = "", workspaces = [], items = [], directoryPickerKind = null, disabled = false, onChange, onReload }) {
						const [customMode, setCustomMode] = React.useState(false);
						const [picking, setPicking] = React.useState(false);
						const [browseData, setBrowseData] = React.useState(null);
						const [pickerErr, setPickerErr] = React.useState("");
						const choices = collectWorkspaceChoices(workspaces, items);
						const matched = value ? choices.find((c) => normalizeClientPath(c.path) === normalizeClientPath(value)) : null;
						const selectValue = customMode ? "__custom__" : matched ? matched.path : value || "";
						async function pickNative() {
							if (picking || disabled) return;
							setPicking(true);
							setPickerErr("");
							try {
								const res = await call("pick_directory", {});
								if (res?.picked) {
									setCustomMode(false);
									onChange(res.picked);
									await onReload?.();
								}
							} catch (err) {
								setPickerErr(humanError(err));
							} finally {
								setPicking(false);
							}
						}
						async function loadBrowse(targetPath) {
							if (picking || disabled) return;
							setPicking(true);
							setPickerErr("");
							try {
								const listing = await call("browse_directory", targetPath ? { path: targetPath } : {});
								setBrowseData(listing);
							} catch (err) {
								setPickerErr(humanError(err));
							} finally {
								setPicking(false);
							}
						}
						return h("div", {
							className: "stack",
							style: { gap: "6px" }
						}, h("label", null, t("workspaceSelectLabel"), h("div", {
							className: "row",
							style: { flexWrap: "nowrap" }
						}, choices.length > 0 && h("select", {
							"data-workspace-select": "true",
							disabled,
							value: selectValue,
							style: {
								flex: "1 1 auto",
								minWidth: 0
							},
							onChange: (event) => {
								const next = event.target.value;
								if (next === "__custom__") {
									setCustomMode(true);
									return;
								}
								setCustomMode(false);
								onChange(next);
							}
						}, h("option", { value: "" }, t("workspaceSelectPlaceholder")), ...choices.map((ws) => h("option", {
							key: ws.path,
							value: ws.path
						}, `📁 ${ws.title}${ws.source === "recent" ? ` (${t("workspaceRecentBadge")})` : ""} — ${ws.path}`)), value && !matched && !customMode && h("option", {
							key: "__current__",
							value
						}, `📁 ${value.split(/[\\/]/).filter(Boolean).at(-1) || value} — ${value}`), h("option", { value: "__custom__" }, t("workspaceCustomOption"))), directoryPickerKind === "native" && button(picking ? t("workspaceBrowsing") : t("workspaceBrowseBtn"), pickNative, {
							disabled: disabled || picking,
							"data-workspace-browse": "true",
							style: { flexShrink: 0 }
						}), directoryPickerKind === "browse" && button(t("workspaceBrowseBtn"), () => browseData ? setBrowseData(null) : loadBrowse(value || void 0), {
							disabled: disabled || picking,
							"data-workspace-browse": "true",
							style: { flexShrink: 0 }
						}), choices.length > 0 && matched && !customMode && button(t("workspaceManualToggle"), () => setCustomMode(true), {
							disabled,
							className: "tsn-pill-btn",
							style: { flexShrink: 0 }
						}))), (choices.length === 0 || customMode || value && !matched) && h("input", {
							"data-workspace-path-input": "true",
							disabled,
							value: value ?? "",
							placeholder: "/path/to/repo or C:\\projects\\my-app",
							onChange: (event) => onChange(event.target.value)
						}), matched && !customMode && value && h("code", {
							className: "small muted",
							style: { wordBreak: "break-all" }
						}, value), browseData && h("div", {
							className: "tsn-triage-card stack",
							style: { gap: "6px" }
						}, h("div", { className: "row between" }, h("div", { className: "row" }, ...(browseData.crumbs ?? []).map((c) => button(c.name, () => loadBrowse(c.path), {
							key: c.path,
							className: "tsn-pill-btn",
							disabled: picking
						}))), h("div", { className: "row" }, button(t("workspaceUseCurrentDir"), () => {
							onChange(browseData.path);
							setBrowseData(null);
							setCustomMode(false);
						}, { className: "primary" }), button(t("close"), () => setBrowseData(null)))), h("div", {
							className: "row",
							style: {
								maxHeight: "140px",
								overflow: "auto"
							}
						}, ...(browseData.entries ?? []).map((ent) => button(`📁 ${ent.name}`, () => loadBrowse(ent.path), {
							key: ent.path,
							className: "tsn-pill-btn",
							disabled: picking
						})))), pickerErr && h("p", {
							className: "small error",
							style: { margin: 0 }
						}, pickerErr));
					}
					function buildFixRouteProps(runRecord, currentData, reloadFn, inspectFn) {
						if (!runRecord || !currentData) return {};
						const rawRoutes = routes(currentData).filter((r) => r.provider && r.model && r.provider !== "deepseek-account");
						if (!rawRoutes.length) return {};
						const coord = runRecord.snapshot?.team?.coordinator;
						const fixRouteChoices = [...rawRoutes].sort((a, b) => {
							return (coord && a.provider === coord.provider && a.model === coord.model ? 0 : 1) - (coord && b.provider === coord.provider && b.model === coord.model ? 0 : 1);
						}).map((r) => ({
							value: JSON.stringify([r.provider, r.model]),
							label: r.label
						}));
						const onFixRouteAndRetry = async (routeJson) => {
							const [provider, model] = JSON.parse(routeJson);
							const item = (currentData.items ?? []).find((it) => it.id === runRecord.itemId);
							if (!item) throw new Error("Task item not found");
							const teamRevId = item.teamRevisionId ?? runRecord.snapshot?.item?.teamRevisionId;
							const teamRev = (currentData.teamRevisions ?? []).find((r) => r.id === teamRevId);
							const draft = teamRev?.draftId ? (currentData.teams ?? []).find((d) => d.id === teamRev.draftId) : null;
							const baseTeam = clone(draft?.team ?? teamRev?.team ?? runRecord.snapshot?.team);
							const replaceMember = (m) => {
								const next = {
									...m,
									provider,
									model
								};
								delete next.reasoningEffort;
								return next;
							};
							const hasAccountRoute = [baseTeam.coordinator, ...baseTeam.roles ?? []].some((m) => m?.provider === "deepseek-account");
							const shouldReplace = (m) => hasAccountRoute ? m?.provider === "deepseek-account" : true;
							if (shouldReplace(baseTeam.coordinator)) baseTeam.coordinator = replaceMember(baseTeam.coordinator);
							baseTeam.roles = (baseTeam.roles ?? []).map((r) => shouldReplace(r) ? replaceMember(r) : r);
							const savedDraft = await call("save_draft", {
								...draft?.id ? {
									id: draft.id,
									expectedRevision: draft.revision
								} : { expectedRevision: 0 },
								team: baseTeam
							});
							const published = await call("publish", {
								id: savedDraft.id,
								expectedRevision: savedDraft.revision
							});
							const updatedItem = await call("save_item", {
								id: item.id,
								expectedRevision: item.revision,
								item: cleanItem({
									...item,
									teamRevisionId: published.id
								})
							});
							const started = await call("start_item", {
								id: updatedItem.id,
								expectedRevision: updatedItem.revision,
								idempotencyKey: identifier("fix-transport")
							});
							await reloadFn();
							await inspectFn((started.run ?? started).id);
						};
						return {
							fixRouteChoices,
							onFixRouteAndRetry
						};
					}
					let activeConfirmHandler = null;
					const syncConfirmFn = () => typeof window !== "undefined" && typeof window?.confirm === "function" ? window.confirm : typeof globalThis.window?.confirm === "function" ? globalThis.window.confirm : null;
					const hasDomEnv = () => typeof document !== "undefined" && typeof document?.createElement === "function";
					const confirmAction = (opts = {}) => {
						const nativeConfirm = syncConfirmFn();
						if (nativeConfirm && !hasDomEnv()) return Promise.resolve(Boolean(nativeConfirm(opts?.message || opts?.title || "Confirm?")));
						if (typeof activeConfirmHandler === "function") return activeConfirmHandler(opts);
						if (nativeConfirm) return Promise.resolve(Boolean(nativeConfirm(opts?.message || opts?.title || "Confirm?")));
						return Promise.resolve(false);
					};
					const fireConfirm = (fn, syncGuard = false) => () => {
						const p = fn();
						if (syncGuard || Boolean(syncConfirmFn()) && !hasDomEnv()) return p;
					};
					function ConfirmDialog({ state, onResolve }) {
						const cancelRef = React.useRef(null);
						React.useEffect(() => {
							if (state) cancelRef.current?.focus?.();
						}, [state]);
						if (!state) return null;
						const finish = (answer) => {
							const resolver = state.resolve;
							onResolve(null);
							resolver?.(Boolean(answer));
						};
						return h("div", {
							className: "tsn-confirm-backdrop",
							onClick: (event) => {
								if (event.target === event.currentTarget) finish(false);
							},
							onKeyDown: (event) => {
								if (event.key === "Escape") {
									event.preventDefault();
									finish(false);
								}
							}
						}, h("div", {
							className: "tsn-confirm-dialog stack",
							role: "dialog",
							"aria-modal": "true",
							"aria-label": state.title || t("confirmCancelBtn"),
							"data-confirm-dialog": "true"
						}, state.title && h("h3", { style: { margin: 0 } }, state.title), h("p", { style: {
							margin: 0,
							whiteSpace: "pre-wrap"
						} }, state.message || ""), h("div", {
							className: "row",
							style: { justifyContent: "flex-end" }
						}, h("button", {
							ref: cancelRef,
							type: "button",
							"data-confirm-cancel": "true",
							onClick: () => finish(false)
						}, state.cancelLabel || t("confirmCancelBtn")), h("button", {
							type: "button",
							className: state.danger ? "danger primary" : "primary",
							"data-confirm-ok": "true",
							onClick: () => finish(true)
						}, state.confirmLabel || t("confirmProceedBtn")))));
					}
					const TeamEditor = createTeamEditor({
						React,
						h,
						t,
						call,
						helpers: {
							routes,
							clone,
							field,
							area,
							choose,
							button,
							confirmAction
						}
					});
					const DetailDrawer = createDetailDrawer({
						React,
						h,
						t
					});
					let injectedBoard = null;
					let injectedLayout = null;
					let injectedUiWorkspace = null;
					const boardSubs = /* @__PURE__ */ new Set();
					if (typeof ctx.inject === "function") {
						ctx.inject(["taskBoard"], (inner) => {
							injectedBoard = inner.get?.("taskBoard") ?? inner.taskBoard ?? null;
							for (const fn of boardSubs) fn();
							inner.effect?.(() => () => {
								injectedBoard = null;
								for (const fn of boardSubs) fn();
							});
						});
						ctx.inject(["layout"], (inner) => {
							injectedLayout = inner.get?.("layout") ?? inner.layout ?? null;
							inner.effect?.(() => () => {
								injectedLayout = null;
							});
						});
						ctx.inject(["uiWorkspace"], (inner) => {
							injectedUiWorkspace = inner.get?.("uiWorkspace") ?? inner.uiWorkspace ?? null;
							inner.effect?.(() => () => {
								injectedUiWorkspace = null;
							});
						});
					}
					const getBoardService = () => {
						try {
							return injectedBoard ?? ctx.get?.("taskBoard") ?? null;
						} catch {
							return null;
						}
					};
					const getLayout = () => {
						try {
							return injectedLayout ?? ctx.get?.("layout") ?? null;
						} catch {
							return null;
						}
					};
					const getUiWorkspace = () => {
						try {
							return injectedUiWorkspace ?? ctx.get?.("uiWorkspace") ?? null;
						} catch {
							return null;
						}
					};
					const useHasExternalBoard = () => React.useSyncExternalStore((fn) => {
						boardSubs.add(fn);
						return () => boardSubs.delete(fn);
					}, () => Boolean(getBoardService()?.dispatch || getBoardService()?.snapshot));
					const preserveActivePanelDuring = async (fn) => {
						const layout = getLayout();
						const activePanel = layout?.panelInfo?.getSnapshot?.()?.activePanelId ?? null;
						if (!activePanel || typeof layout?.selectPanel !== "function") return fn();
						let stopped = false;
						let restoring = false;
						const restoreIfClearedByArchive = () => {
							if (stopped || restoring) return;
							if ((layout.panelInfo?.getSnapshot?.()?.activePanelId ?? null) !== null) return;
							if (getUiWorkspace()?.selection?.getSnapshot?.()?.sessionId) return;
							restoring = true;
							try {
								layout.selectPanel(activePanel);
							} catch {} finally {
								restoring = false;
							}
						};
						let unsub = null;
						try {
							if (typeof layout.panelInfo?.subscribe === "function") unsub = layout.panelInfo.subscribe(restoreIfClearedByArchive);
						} catch {}
						try {
							const value = await fn();
							restoreIfClearedByArchive();
							return value;
						} finally {
							setTimeout(() => {
								stopped = true;
								try {
									unsub?.();
								} catch {}
							}, 2500).unref?.();
						}
					};
					const openSession = async (sessionId) => {
						if (!sessionId) return;
						const ws = getUiWorkspace();
						if (ws && typeof ws.openSession === "function") {
							try {
								const archived = ws.workspaces?.list?.getSnapshot?.()?.archivedSessionIds ?? [];
								if (Array.isArray(archived) && archived.includes(sessionId) && typeof ws.unarchiveSession === "function") await ws.unarchiveSession(sessionId);
							} catch {}
							try {
								await ws.openSession(sessionId);
								return;
							} catch {}
						}
						try {
							getLayout()?.selectPanel?.(null);
						} catch {}
					};
					const openStudio = () => {
						try {
							getLayout()?.selectPanel?.("team-studio");
						} catch {}
					};
					const openStudioBoard = () => {
						try {
							window.localStorage.setItem("teamStudio.view", "board");
						} catch {}
						try {
							window.dispatchEvent(new CustomEvent("team-studio:open-tab", { detail: { tab: "board" } }));
						} catch {}
						openStudio();
					};
					const openBoardPanel = () => {
						try {
							getLayout()?.selectPanel?.("task-board");
						} catch {}
					};
					const PipelineEditor = createPipelineEditor({
						React,
						h,
						t,
						call,
						helpers: {
							field,
							area,
							choose,
							button,
							confirmAction
						}
					});
					const BoardSeats = createBoardSeats({
						React,
						h,
						t,
						call,
						getBoardService,
						openSession,
						openStudio,
						preserveActivePanelDuring
					});
					function FlowEditor({ data, record, setRecord, dirty, setDirty, busy, work, reload, onError }) {
						const flow = record.workflow;
						const [selected, setSelected] = React.useState(flow.nodes[0]?.id ?? "");
						const [addType, setAddType] = React.useState("role");
						const [from, setFrom] = React.useState("");
						const [to, setTo] = React.useState("");
						const [when, setWhen] = React.useState("always");
						const [zoom, setZoom] = React.useState(1);
						const dragging = React.useRef(null);
						const fitCanvas = () => {
							if (!flow.nodes.length) {
								setZoom(1);
								return;
							}
							const maxX = Math.max(...flow.nodes.map((n) => Number(n.x ?? 0) + 200), 600);
							const maxY = Math.max(...flow.nodes.map((n) => Number(n.y ?? 0) + 120), 400);
							const target = Math.min(1, Math.max(.5, Math.min(900 / maxX, 520 / maxY)));
							setZoom(Math.round(target * 20) / 20);
						};
						const hasDeclaredStages = Array.isArray(flow.stages) && flow.stages.length > 0;
						React.useEffect(() => {
							if (!flow.nodes.some((node) => node.id === selected)) setSelected(flow.nodes[0]?.id ?? "");
						}, [flow.nodes, selected]);
						const update = (next, { dropStages = true } = {}) => {
							const clean = dropStages && Object.hasOwn(next, "stages") ? (({ stages: _dropped, ...rest }) => rest)(next) : next;
							setRecord({
								...record,
								workflow: clean
							});
							setDirty(true);
						};
						const patch = (changes, opts) => update({
							...flow,
							...changes
						}, opts);
						const active = flow.nodes.find((node) => node.id === selected);
						const changeNode = (changes) => patch({ nodes: flow.nodes.map((node) => node.id === selected ? {
							...node,
							...changes
						} : node) });
						const config = (changes) => changeNode({ config: {
							...active.config,
							...changes
						} });
						function add() {
							let index = flow.nodes.length + 1;
							while (flow.nodes.some((node) => node.id === `node-${index}`)) index++;
							const configs = {
								start: {},
								role: {
									role: "analyst",
									prompt: t("task"),
									maxAttempts: 1
								},
								team: { prompt: t("task") },
								artifact: {
									artifactType: "report",
									title: t("node_artifact"),
									content: ""
								},
								condition: {
									sourceNodeId: flow.nodes.find((node) => node.type === "role")?.id ?? flow.nodes[0]?.id ?? "",
									field: "output",
									operator: "truthy"
								},
								parallel: {},
								join: {},
								approval: { prompt: t("gate") },
								subflow: { workflowRevisionId: revisionOptions(data, "workflow")[0]?.value ?? "" },
								end: {}
							};
							const node = {
								id: `node-${index}`,
								type: addType,
								label: t(`node_${addType}`),
								x: 40 + flow.nodes.length % 5 * 250,
								y: 60 + Math.floor(flow.nodes.length / 5) * 150,
								config: configs[addType]
							};
							patch({ nodes: [...flow.nodes, node] });
							setSelected(node.id);
						}
						function dragMove(event, node) {
							const drag = dragging.current;
							if (!drag || drag.id !== node.id) return;
							const x = Math.max(0, Math.min(1400, Math.round(drag.x + event.clientX - drag.clientX)));
							const y = Math.max(0, Math.min(800, Math.round(drag.y + event.clientY - drag.clientY)));
							patch({ nodes: flow.nodes.map((item) => item.id === node.id ? {
								...item,
								x,
								y
							} : item) });
						}
						function inspector() {
							if (!active) return h("p", { className: "muted" }, t("nodeHelp"));
							const nodeChoices = flow.nodes.filter((node) => node.id !== selected).map((node) => ({
								value: node.id,
								label: node.label || node.id
							}));
							const roleChoices = [.../* @__PURE__ */ new Set([
								"lead",
								...(data.teams ?? []).flatMap((record) => record.team.roles.map((role) => role.name)),
								...(data.teamRevisions ?? []).flatMap((record) => record.team.roles.map((role) => role.name))
							])].map((role) => ({
								value: role,
								label: role
							}));
							return h("section", { className: "card" }, h("h3", null, t("config")), h("p", { className: "small muted" }, `${active.id} · ${t(`node_${active.type}`)}`), field(t("label"), active.label, (label) => changeNode({ label })), h("div", { className: "row" }, field(t("x"), active.x, (x) => changeNode({ x }), {
								type: "number",
								min: 0,
								max: 1400
							}), field(t("y"), active.y, (y) => changeNode({ y }), {
								type: "number",
								min: 0,
								max: 800
							})), active.type === "role" && h(React.Fragment, null, choose(t("role"), active.config.role, roleChoices, (role) => config({ role })), area(t("prompt"), active.config.prompt, (prompt) => config({ prompt })), field(t("maxAttempts"), active.config.maxAttempts ?? 1, (maxAttempts) => config({ maxAttempts }), {
								type: "number",
								min: 1,
								max: 5
							}), h("label", { className: "check" }, h("input", {
								type: "checkbox",
								checked: !!active.config.readOnly,
								onChange: (event) => config({ readOnly: event.target.checked })
							}), t("readOnlyStage")), h(ListField, {
								label: t("requiredArtifacts"),
								values: active.config.requiredArtifacts ?? [],
								onChange: (requiredArtifacts) => config({ requiredArtifacts })
							})), active.type === "team" && h(React.Fragment, null, choose(t("teamVersion"), active.config.teamRevisionId ?? "", revisionOptions(data, "team"), (teamRevisionId) => {
								const next = { ...active.config };
								if (teamRevisionId) next.teamRevisionId = teamRevisionId;
								else delete next.teamRevisionId;
								changeNode({ config: next });
							}, t("currentTeam")), area(t("prompt"), active.config.prompt, (prompt) => config({ prompt }))), active.type === "artifact" && h(React.Fragment, null, choose(t("artifactType"), active.config.artifactType, [
								"spec",
								"design",
								"tasks",
								"report",
								"result"
							].map((value) => ({
								value,
								label: value
							})), (artifactType) => config({ artifactType })), field(t("name"), active.config.title, (title) => config({ title })), area(t("content"), active.config.content ?? "", (content) => config({ content })), h("label", { className: "check" }, h("input", {
								type: "checkbox",
								checked: !!active.config.openspec,
								onChange: (event) => config({ openspec: event.target.checked })
							}), t("openspec"))), active.type === "condition" && h(React.Fragment, null, choose(t("sourceNode"), active.config.sourceNodeId, nodeChoices, (sourceNodeId) => config({ sourceNodeId })), choose(t("conditionField"), active.config.field ?? "output", [
								"output",
								"pass",
								"approved",
								"status",
								"result",
								"output.pass",
								"output.approved",
								"output.status",
								"output.result"
							].map((value) => ({
								value,
								label: value
							})), (field) => config({ field })), choose(t("operator"), active.config.operator, [
								"equals",
								"contains",
								"truthy"
							].map((value) => ({
								value,
								label: value
							})), (operator) => config({ operator })), active.config.operator !== "truthy" && h(JsonField, {
								label: t("value"),
								value: active.config.value,
								onChange: (value) => config({ value }),
								onError
							})), active.type === "approval" && area(t("prompt"), active.config.prompt, (prompt) => config({ prompt })), active.type === "subflow" && choose(t("flowVersion"), active.config.workflowRevisionId, revisionOptions(data, "workflow").filter((item) => !record.id || !item.value.startsWith(`${record.id}-r`)), (workflowRevisionId) => config({ workflowRevisionId })), active.type === "end" && h(React.Fragment, null, choose(t("status"), active.config.verdict ?? "succeeded", ["succeeded", "failed"].map((value) => ({
								value,
								label: status(value)
							})), (verdict) => {
								if (verdict) config({ verdict });
							}), area(t("message"), active.config.message ?? "", (message) => config({ message }))), button(t("remove"), () => patch({
								nodes: flow.nodes.filter((node) => node.id !== active.id),
								edges: flow.edges.filter((edge) => edge.source !== active.id && edge.target !== active.id)
							}), {
								disabled: busy,
								className: "danger"
							}));
						}
						return h("div", { className: "stack" }, h("section", { className: "card" }, hasDeclaredStages && h("div", {
							className: "tsn-triage-card warn small",
							"data-flow-stages-warn": "true"
						}, t("flowStagesDroppedWarn")), field(t("name"), flow.name, (name) => patch({ name })), area(t("description"), flow.description ?? "", (description) => patch({ description })), h(DefinitionLifecycle, {
							data,
							record,
							kind: "workflow"
						}), dirty && h("p", { className: "small muted" }, t("unsaved"))), h("div", { className: "editor-grid" }, h("section", { className: "card stack" }, h("p", { className: "small muted" }, t("flowHelp")), h("div", { className: "row between" }, h("div", { className: "row" }, choose(t("nodeType"), addType, TYPES.map((type) => ({
							value: type,
							label: t(`node_${type}`)
						})), (value) => {
							if (value) setAddType(value);
						}), button(t("addNode"), add, { disabled: busy || flow.nodes.length >= 64 })), h("div", {
							className: "row",
							style: { gap: "4px" }
						}, button(t("dagZoomOut"), () => setZoom((z) => Math.max(.5, Math.round((z - .1) * 10) / 10)), {
							className: "tsn-pill-btn",
							"data-dag-zoom-out": "true"
						}), h("span", { className: "badge" }, `${Math.round(zoom * 100)}%`), button(t("dagZoomIn"), () => setZoom((z) => Math.min(1.5, Math.round((z + .1) * 10) / 10)), {
							className: "tsn-pill-btn",
							"data-dag-zoom-in": "true"
						}), button(t("dagZoomFit"), fitCanvas, {
							className: "tsn-pill-btn",
							"data-dag-fit": "true"
						}))), h("div", { className: "canvas-scroll" }, h("div", {
							className: "canvas",
							"aria-label": t("workflows"),
							style: {
								transform: zoom !== 1 ? `scale(${zoom})` : void 0,
								transformOrigin: "top left"
							}
						}, h("svg", {
							width: 1600,
							height: 900,
							"aria-hidden": true
						}, h("defs", null, h("marker", {
							id: "tsn-arrow",
							markerWidth: 8,
							markerHeight: 8,
							refX: 7,
							refY: 4,
							orient: "auto"
						}, h("path", {
							d: "M0 0 L8 4 L0 8",
							fill: "var(--dsw-alias-label-secondary)"
						}))), ...flow.edges.map((edge) => {
							const a = flow.nodes.find((node) => node.id === edge.source);
							const b = flow.nodes.find((node) => node.id === edge.target);
							if (!a || !b) return null;
							const x1 = a.x + 180, y1 = a.y + 36, x2 = b.x, y2 = b.y + 36;
							return h("g", { key: edge.id }, h("path", {
								d: `M${x1},${y1} C${x1 + 55},${y1} ${x2 - 55},${y2} ${x2},${y2}`,
								fill: "none",
								stroke: "var(--dsw-alias-label-secondary)",
								strokeWidth: 1.5,
								markerEnd: "url(#tsn-arrow)"
							}), h("text", {
								x: (x1 + x2) / 2,
								y: (y1 + y2) / 2 - 8,
								fill: "var(--dsw-alias-label-secondary)",
								fontSize: 11
							}, t(edge.when ?? "always")));
						})), ...flow.nodes.map((node) => h("div", {
							key: node.id,
							className: `flow-node${selected === node.id ? " active" : ""}`,
							style: {
								left: node.x,
								top: node.y
							}
						}, h("button", {
							type: "button",
							className: "node-head",
							"aria-label": `${t("moveNode")}: ${node.label || node.id}`,
							onClick: () => setSelected(node.id),
							onPointerDown: (event) => {
								setSelected(node.id);
								dragging.current = {
									id: node.id,
									x: node.x,
									y: node.y,
									clientX: event.clientX,
									clientY: event.clientY
								};
								event.currentTarget.setPointerCapture(event.pointerId);
							},
							onPointerMove: (event) => dragMove(event, node),
							onPointerUp: () => {
								dragging.current = null;
							},
							onPointerCancel: () => {
								dragging.current = null;
							},
							onKeyDown: (event) => {
								const changes = {
									ArrowLeft: [-10, 0],
									ArrowRight: [10, 0],
									ArrowUp: [0, -10],
									ArrowDown: [0, 10]
								}[event.key];
								if (!changes) return;
								event.preventDefault();
								patch({ nodes: flow.nodes.map((item) => item.id === node.id ? {
									...item,
									x: Math.max(0, Math.min(1400, item.x + changes[0])),
									y: Math.max(0, Math.min(800, item.y + changes[1]))
								} : item) });
							}
						}, node.label || t(`node_${node.type}`)), h("div", { className: "node-meta" }, `${node.id} · ${t(`node_${node.type}`)}`))))), h("h3", null, t("edges")), h("div", { className: "row" }, choose(t("from"), from, flow.nodes.map((node) => ({
							value: node.id,
							label: node.label || node.id
						})), setFrom), choose(t("to"), to, flow.nodes.map((node) => ({
							value: node.id,
							label: node.label || node.id
						})), setTo), choose(t("when"), when, [
							"always",
							"pass",
							"fail"
						].map((value) => ({
							value,
							label: t(value)
						})), (value) => {
							if (value) setWhen(value);
						}), button(t("connect"), () => {
							if (!from || !to || from === to) return;
							patch({ edges: [...flow.edges, {
								id: identifier("edge"),
								source: from,
								target: to,
								when
							}] });
						}, { disabled: busy || !from || !to || from === to || flow.edges.length >= 256 })), ...flow.edges.map((edge) => h("div", {
							className: "edge-row",
							key: edge.id
						}, h("span", null, `${edge.source} → ${edge.target} · ${t(edge.when ?? "always")}`), button(t("remove"), () => patch({ edges: flow.edges.filter((item) => item.id !== edge.id) }), { disabled: busy })))), inspector()), h("div", { className: "row" }, button(t("validate"), () => work(async () => {
							await call("validate_workflow", { workflow: flow });
							return t("valid");
						}), { disabled: busy }), button(t("save"), () => work(async () => {
							setRecord(await call("save_workflow", {
								...record.id ? { id: record.id } : {},
								expectedRevision: record.revision ?? 0,
								workflow: flow
							}));
							setDirty(false);
							await reload();
							return t("saved");
						}), {
							disabled: busy,
							className: "primary"
						}), button(t("publish"), () => work(async () => {
							await call("publish_workflow", {
								id: record.id,
								expectedRevision: record.revision
							});
							await reload();
							return t("published");
						}), { disabled: busy || dirty || !record.id })));
					}
					function formatValidationIssues(issues) {
						if (!Array.isArray(issues) || !issues.length) return "";
						const tr = (key, fallback) => {
							const val = t(key);
							return val && val !== key ? val : fallback;
						};
						const translateMessage = (issue) => {
							const raw = String(issue?.message ?? "").trim();
							const minMatch = raw.match(/expected (string|array|number) to (?:have|be) >=(\d+)/i);
							const maxMatch = raw.match(/expected (string|array|number) to (?:have|be) <=(\d+)/i);
							const origin = issue?.origin || minMatch?.[1]?.toLowerCase() || maxMatch?.[1]?.toLowerCase() || "";
							const minVal = issue?.minimum ?? (minMatch ? Number(minMatch[2]) : void 0);
							const maxVal = issue?.maximum ?? (maxMatch ? Number(maxMatch[2]) : void 0);
							if (issue?.code === "too_small" || minMatch) {
								if (origin === "string" && minVal === 1) return tr("validationMsgRequired", "must not be empty");
								if (origin === "string" && Number.isFinite(minVal)) return tr("validationMsgMinChars", "at least {n} characters").replace("{n}", String(minVal));
								if (origin === "array" && Number.isFinite(minVal)) return tr("validationMsgMinItems", "at least {n} item(s)").replace("{n}", String(minVal));
								if (origin === "number" && Number.isFinite(minVal)) return tr("validationMsgMinNum", "must be at least {n}").replace("{n}", String(minVal));
							}
							if (issue?.code === "too_big" || maxMatch) {
								if (origin === "string" && Number.isFinite(maxVal)) return tr("validationMsgMaxChars", "at most {n} characters").replace("{n}", String(maxVal));
								if (origin === "array" && Number.isFinite(maxVal)) return tr("validationMsgMaxItems", "at most {n} item(s)").replace("{n}", String(maxVal));
								if (origin === "number" && Number.isFinite(maxVal)) return tr("validationMsgMaxNum", "must be at most {n}").replace("{n}", String(maxVal));
							}
							if (issue?.code === "invalid_type" || /^Invalid input:/i.test(raw)) return tr("validationMsgInvalidType", "invalid or missing value");
							return raw;
						};
						const lines = [];
						for (const issue of issues.slice(0, 6)) {
							const pathParts = Array.isArray(issue?.path) ? issue.path.map(String) : [];
							const leaf = pathParts.at(-1) || pathParts[0] || "";
							const fieldKey = `validationField_${leaf}`;
							const translatedField = leaf ? t(fieldKey) : "";
							const fieldLabel = translatedField && translatedField !== fieldKey ? translatedField : pathParts.join(".");
							const msg = translateMessage(issue);
							const line = fieldLabel ? `• ${fieldLabel}: ${msg}` : `• ${msg}`;
							if (line && !lines.includes(line)) lines.push(line);
						}
						return `${t("validationFailedPrefix")}\n${lines.join("\n")}`;
					}
					function humanError(error, entityKind = "") {
						if (Array.isArray(error?.issues) && error.issues.length > 0) return formatValidationIssues(error.issues);
						const message = String(error?.message ?? error ?? "");
						const trimmed = message.trim();
						if (trimmed.startsWith("[")) try {
							const parsed = JSON.parse(trimmed);
							if (Array.isArray(parsed) && parsed.length > 0 && (parsed[0]?.message || parsed[0]?.path || parsed[0]?.code)) return formatValidationIssues(parsed);
						} catch {}
						if (message.includes("STALE_REVISION")) {
							if (entityKind === "team") return t("staleTeamConflict");
							if (entityKind === "workflow") return t("staleWorkflowConflict");
							if (entityKind === "run") return t("staleRunConflict");
							if (entityKind === "item") return t("staleItemConflict");
							return t("moveConflict");
						}
						if (/STALE_APPROVAL|PLAN_REVIEW|PLAN_HASH|PLAN_REVISION|NEEDS_NEW_REVIEW/.test(message)) return t("planChanged");
						if (message.includes("NATIVE_TOTAL_TOKEN_BUDGET_REQUIRED")) return t("totalTokenMissing");
						if (message.includes("STORE_RECOVERY_REQUIRED")) return t("storageRecoveryHelp");
						if (message.includes("Choose an absolute project directory")) return t("absoluteProjectRequired");
						const code = String(error?.code ?? message.split(":")[0]).trim();
						const translated = t(`action_${code}`);
						return translated !== `action_${code}` ? translated : message;
					}
					function StorageUnavailable({ value, onRefresh }) {
						return h("section", {
							className: "card stack",
							role: "alert",
							"data-storage-unavailable": true
						}, h("h2", null, t("storageUnavailable")), h("p", null, t("storageRecoveryHelp")), h("details", null, h("summary", null, t("technicalDetails")), h("pre", null, bounded(value?.storageSafety ?? value?.reason ?? "STORE_RECOVERY_REQUIRED"))), button(t("refresh"), onRefresh));
					}
					function ItemEditor({ data, record, setRecord, busy, work, reload, onClose, onSaved, onStarted, onItemPersisted, onOpenDraft, error, embeddedInDrawer = false }) {
						const item = record.item;
						const close = onClose;
						const patch = (values) => setRecord((prev) => prev ? {
							...prev,
							item: {
								...prev.item,
								...values
							}
						} : prev);
						const [triage, setTriage] = React.useState(null);
						const [triaging, setTriaging] = React.useState(false);
						const [creatingDraft, setCreatingDraft] = React.useState(false);
						const [triageError, setTriageError] = React.useState("");
						const [initialCol, setInitialCol] = React.useState("");
						const [itemGitInfo, setItemGitInfo] = React.useState(null);
						const mountedRef = React.useRef(true);
						const persistedRecordRef = React.useRef(record);
						persistedRecordRef.current = record;
						const triageReqRef = React.useRef(0);
						const triageAbortRef = React.useRef(null);
						React.useEffect(() => {
							mountedRef.current = true;
							return () => {
								mountedRef.current = false;
								triageAbortRef.current?.abort?.();
							};
						}, []);
						React.useEffect(() => {
							if (!item.git?.enabled) return void 0;
							const targetDir = String(item.git.repoRoot || item.cwd || "").trim();
							if (!targetDir) {
								setItemGitInfo(null);
								return;
							}
							let cancelled = false;
							call("git_inspect", { cwd: targetDir }).then((info) => {
								if (cancelled || !mountedRef.current) return;
								setItemGitInfo(info ?? null);
							}).catch(() => {
								if (!cancelled && mountedRef.current) setItemGitInfo(null);
							});
							return () => {
								cancelled = true;
							};
						}, [
							Boolean(item.git?.enabled),
							item.git?.repoRoot,
							item.cwd
						]);
						const pickedTeamRev = (data.teamRevisions ?? []).find((r) => r.id === item.teamRevisionId);
						const pickedKanbanCols = pickedTeamRev?.team?.kanbanColumns ?? [];
						const effectiveInitialCol = pickedKanbanCols.some((c) => `col:${c.id}` === initialCol) ? initialCol : "";
						const signature = buildTriageSignature({
							title: item.title,
							task: item.description,
							criteria: item.criteria,
							cwd: item.cwd
						});
						const latestItemRef = React.useRef({
							record,
							item,
							signature
						});
						latestItemRef.current = {
							record,
							item,
							signature
						};
						React.useEffect(() => {
							triageReqRef.current += 1;
							triageAbortRef.current?.abort?.();
							triageAbortRef.current = null;
							setTriaging(false);
						}, [signature, record.id]);
						const activeTriage = triage && triage.signature === signature ? triage : null;
						const hasRealTeams = (data.teamRevisions ?? []).some((r) => !isSmokeFixture(r));
						const prefillSources = !record.id ? [...data.items ?? []].filter((it) => !it.externalTaskId && !ITEM_SERVICE_RE.test(it.title ?? "")).sort((a, b) => Number(b.updatedAt ?? 0) - Number(a.updatedAt ?? 0)) : [];
						async function runItemTriage() {
							const text = String(item.description || item.title || "").trim();
							if (!text || triaging || busy) return;
							const reqId = ++triageReqRef.current;
							const sentSig = signature;
							const sentItemId = record.id ?? null;
							const sentTeamId = item.teamRevisionId ?? null;
							triageAbortRef.current?.abort?.();
							const ctrl = typeof AbortController === "function" ? new AbortController() : null;
							triageAbortRef.current = ctrl;
							setTriaging(true);
							setTriageError("");
							try {
								const res = await call("triage_task", {
									title: item.title ?? "",
									task: text,
									criteria: item.criteria ?? "",
									cwd: item.cwd ?? ""
								}, ctrl ? { signal: ctrl.signal } : {});
								if (!mountedRef.current || triageReqRef.current !== reqId) return;
								const cur = latestItemRef.current;
								if (cur.signature !== sentSig || (cur.record?.id ?? null) !== sentItemId) return;
								const nextCriteria = !String(cur.item.criteria ?? "").trim() && res.suggestedCriteria ? res.suggestedCriteria : cur.item.criteria;
								const nextFlow = !cur.item.workflowRevisionId ? res.recommendedWorkflowRevisionId || mapPipelineToWorkflowRevisionId(res.recommendedPipelineId, data.workflowRevisions) || "" : cur.item.workflowRevisionId;
								if (!String(cur.item.criteria ?? "").trim() && res.suggestedCriteria || res.recommendedTeamId || !cur.item.workflowRevisionId && nextFlow) setRecord((prev) => {
									if (!prev) return prev;
									if (buildTriageSignature({
										title: prev.item.title,
										task: prev.item.description,
										criteria: prev.item.criteria,
										cwd: prev.item.cwd
									}) !== sentSig || (prev.id ?? null) !== sentItemId) return prev;
									const applyCriteria = !String(prev.item.criteria ?? "").trim() && res.suggestedCriteria ? res.suggestedCriteria : prev.item.criteria;
									const applyTeam = res.recommendedTeamId && (prev.item.teamRevisionId ?? null) === sentTeamId ? res.recommendedTeamId : prev.item.teamRevisionId;
									const applyFlow = !prev.item.workflowRevisionId && nextFlow ? nextFlow : prev.item.workflowRevisionId;
									return {
										...prev,
										item: {
											...prev.item,
											criteria: applyCriteria,
											teamRevisionId: applyTeam,
											...applyFlow ? { workflowRevisionId: applyFlow } : {}
										}
									};
								});
								const nextSig = buildTriageSignature({
									title: cur.item.title,
									task: cur.item.description,
									criteria: nextCriteria,
									cwd: cur.item.cwd
								});
								setTriage({
									...res,
									signature: nextSig
								});
							} catch (reason) {
								if (reason?.name === "AbortError") return;
								if (mountedRef.current && triageReqRef.current === reqId) setTriageError(humanError(reason));
							} finally {
								if (triageAbortRef.current === ctrl) triageAbortRef.current = null;
								if (mountedRef.current && triageReqRef.current === reqId) setTriaging(false);
							}
						}
						async function createItemDraft() {
							if (!activeTriage?.proposedTeam || creatingDraft || busy) return;
							setCreatingDraft(true);
							setTriageError("");
							try {
								const chosenDefaultPipeline = item.workflowRevisionId || activeTriage?.recommendedWorkflowRevisionId || activeTriage?.recommendedPipelineId || "";
								const draft = await call("triage_create_draft", { team: chosenDefaultPipeline ? {
									...activeTriage.proposedTeam,
									defaultPipelineId: chosenDefaultPipeline
								} : activeTriage.proposedTeam });
								if (!mountedRef.current) return;
								let savedItemId = record.id ?? null;
								if (draft?.id) {
									const isRuLocale = t("lead") === "Координатор";
									const titleText = String(item.title ?? "").trim() || String(item.description ?? "").trim().split(/\r?\n/)[0].slice(0, 160) || (isRuLocale ? "Задача" : "Task");
									const descText = String(item.description || titleText).trim();
									const effectiveCriteria = String(item.criteria ?? "").trim() || activeTriage?.suggestedCriteria || (isRuLocale ? "Проверить полноту решения и соответствие постановке задачи." : "Verify solution completeness and compliance with task requirements.");
									if (String(item.cwd ?? "").trim() && descText) {
										const savedItem = await call("save_item", {
											...record.id ? {
												id: record.id,
												expectedRevision: record.revision
											} : { expectedRevision: 0 },
											item: cleanItem({
												...item,
												title: titleText,
												description: descText,
												criteria: effectiveCriteria,
												teamRevisionId: null,
												pendingTeamDraftId: draft.id
											})
										});
										if (!mountedRef.current) return;
										if (savedItem?.id) {
											savedItemId = savedItem.id;
											setRecord({
												id: savedItem.id,
												revision: savedItem.revision,
												item: cleanItem(savedItem)
											});
											onItemPersisted?.(savedItem);
										}
									}
									writeDraftContext(draft.id, {
										draftId: draft.id,
										sessionId: item.originSessionId ?? "",
										itemId: savedItemId,
										cardId: null,
										title: titleText,
										description: descText,
										criteria: effectiveCriteria,
										cwd: String(item.cwd ?? "").trim(),
										savedAt: Date.now()
									});
									try {
										window.localStorage.setItem("teamStudio.focusDraftId", draft.id);
									} catch {}
									try {
										window.dispatchEvent(new CustomEvent("team-studio:focus-draft", { detail: { draftId: draft.id } }));
									} catch {}
								}
								await reload();
								if (!mountedRef.current) return;
								onOpenDraft?.(draft);
							} catch (reason) {
								if (mountedRef.current) setTriageError(humanError(reason));
							} finally {
								if (mountedRef.current) setCreatingDraft(false);
							}
						}
						return h("section", { className: "card stack" }, !embeddedInDrawer && h("div", { className: "row between" }, h("h2", null, t("task")), button(t("close"), close)), record.id && record.initialStatus !== "backlog" && h("p", {
							className: "small muted",
							"data-edit-resets-warn": "true"
						}, t("editResetsStatusSmart")), record.sourceTitle && h("div", {
							className: "tsn-triage-card ok small",
							"data-item-prefilled-banner": "true"
						}, `${t("prefilledBanner")} «${record.sourceTitle}»`), !record.id && prefillSources.length > 0 && h("label", null, t("prefillFromExisting"), h("select", {
							"data-item-prefill-select": "true",
							disabled: busy,
							value: "",
							onChange: (event) => {
								const picked = prefillSources.find((it) => it.id === event.target.value);
								if (!picked) return;
								setRecord({
									...record,
									sourceTitle: picked.title,
									item: prefillItemFrom(picked, data)
								});
							}
						}, h("option", { value: "" }, t("prefillChoosePlaceholder")), ...prefillSources.map((it) => h("option", {
							key: it.id,
							value: it.id
						}, `📋 ${it.title} · ${status(it.status)}`)))), field(t("name"), item.title, (title) => patch({ title })), area(t("description"), item.description, (description) => patch({ description })), area(t("criteria"), item.criteria, (criteria) => patch({ criteria })), h(WorkspacePickerField, {
							value: item.cwd ?? "",
							workspaces: data.workspaces ?? [],
							items: data.items ?? [],
							directoryPickerKind: data.directoryPickerKind ?? null,
							disabled: busy,
							onChange: (cwd) => patch({
								cwd,
								...item.git?.enabled ? { git: {
									...item.git,
									repoRoot: cwd
								} } : {}
							}),
							onReload: reload
						}), h("div", {
							className: `tsn-triage-card${item.git?.enabled ? " ok" : ""}`,
							"data-item-git-config": "true"
						}, h("div", { className: "row between" }, h("label", {
							className: "check",
							style: {
								margin: 0,
								fontWeight: 600,
								color: "var(--dsw-alias-label-primary)"
							}
						}, h("input", {
							type: "checkbox",
							"data-item-git-enable": "true",
							checked: Boolean(item.git?.enabled),
							onChange: (e) => {
								const enabled = Boolean(e.target.checked);
								patch({ git: enabled ? {
									...item.git && typeof item.git === "object" ? item.git : {},
									enabled: true,
									repoRoot: item.git?.repoRoot || item.cwd || "",
									baseRef: item.git?.baseRef || itemGitInfo?.defaultBaseRef || "",
									branch: item.git?.branch || "",
									autoCommit: item.git?.autoCommit !== false,
									cleanupOnDone: item.git?.cleanupOnDone !== false
								} : item.git ? {
									...item.git,
									enabled: false
								} : void 0 });
							}
						}), `🌿 ${t("bsGitEnable")}`), item.git?.enabled && itemGitInfo?.isGitRepo && h("span", { className: "badge badge-ok" }, `✓ Git · ${itemGitInfo.currentBranch || itemGitInfo.defaultBaseRef || "HEAD"}`), item.git?.enabled && itemGitInfo && !itemGitInfo.isGitRepo && h("span", { className: "badge badge-warn" }, `⚠ ${t("bsGitNotRepo")}`)), item.git?.enabled && h("div", {
							className: "stack",
							style: {
								gap: "8px",
								marginTop: "6px"
							}
						}, h("div", { className: "row" }, h("div", { style: { flex: "1 1 180px" } }, Array.isArray(itemGitInfo?.branches) && itemGitInfo.branches.length > 0 ? choose(t("bsGitBaseRef"), item.git?.baseRef || itemGitInfo.defaultBaseRef || itemGitInfo.branches[0] || "", itemGitInfo.branches.map((br) => ({
							value: br,
							label: br
						})), (baseRef) => patch({ git: {
							...item.git,
							baseRef
						} })) : field(t("bsGitBaseRef"), item.git?.baseRef ?? "", (baseRef) => patch({ git: {
							...item.git,
							baseRef
						} }), { placeholder: "main" })), h("div", { style: { flex: "1 1 200px" } }, field(t("bsGitBranch"), item.git?.branch ?? "", (branch) => patch({ git: {
							...item.git,
							branch
						} }), { placeholder: t("bsGitBranchAuto") }))), h("div", { className: "row" }, h("label", {
							className: "check",
							style: { margin: 0 }
						}, h("input", {
							type: "checkbox",
							checked: item.git?.autoCommit !== false,
							onChange: (e) => patch({ git: {
								...item.git,
								autoCommit: Boolean(e.target.checked)
							} })
						}), t("bsGitAutoCommit")), h("label", {
							className: "check",
							style: { margin: 0 }
						}, h("input", {
							type: "checkbox",
							checked: item.git?.cleanupOnDone !== false,
							onChange: (e) => patch({ git: {
								...item.git,
								cleanupOnDone: Boolean(e.target.checked)
							} })
						}), t("bsGitCleanupDone"))), h("div", {
							className: "stack",
							style: { gap: "4px" }
						}, h("div", {
							className: "row",
							style: { alignItems: "flex-end" }
						}, h("div", { style: { flex: "2 1 240px" } }, field(t("bsGitCleanupCommand"), item.git?.cleanupCommand ?? "", (cleanupCommand) => patch({ git: {
							...item.git,
							cleanupCommand
						} }), {
							placeholder: t("bsGitCleanupCmdPlaceholder"),
							spellCheck: false,
							autoComplete: "off",
							"data-item-git-cleanup-command": "true",
							style: { fontFamily: "ui-monospace, Consolas, monospace" }
						})), Boolean(String(item.git?.cleanupCommand ?? "").trim()) && h("div", { style: { flex: "0 0 140px" } }, field(t("cleanupTimeoutLabel"), String(item.git?.cleanupTimeoutSeconds ?? 120), (val) => {
							const digits = String(val ?? "").replace(/[^\d]/g, "");
							const num = Number.parseInt(digits, 10);
							patch({ git: {
								...item.git,
								cleanupTimeoutSeconds: Number.isFinite(num) ? num : ""
							} });
						}, {
							type: "text",
							inputMode: "numeric",
							placeholder: "5–600",
							"data-item-git-cleanup-timeout": "true",
							onBlur: () => {
								const num = Number.parseInt(String(item.git?.cleanupTimeoutSeconds ?? ""), 10);
								const clamped = Number.isFinite(num) && num > 0 ? Math.max(5, Math.min(600, num)) : 120;
								patch({ git: {
									...item.git,
									cleanupTimeoutSeconds: clamped
								} });
							}
						}))), h("span", { className: "small muted" }, t("bsGitCleanupHelp"))))), h("div", {
							className: `tsn-triage-card${activeTriage ? activeTriage.verdict === "match" ? " ok" : " warn" : ""}`,
							"data-item-triage-helper": "true"
						}, h("div", { className: "row between" }, h("div", { className: "row" }, h("span", { className: "badge badge-info" }, activeTriage ? activeTriage.source === "ai" ? t("triageAiBadge") : t("triageAutoBadge") : t("triageHelperBadge")), activeTriage && h("span", { className: `badge ${activeTriage.verdict === "match" ? "badge-ok" : "badge-warn"}` }, activeTriage.verdict === "match" ? t("triageMatchOk") : t("triageNeedCreate"))), button(triaging ? t("dockTriaging") : activeTriage ? t("triageReevaluate") : t("triageFindBtn"), runItemTriage, {
							disabled: busy || triaging || !String(item.description || item.title || "").trim(),
							className: activeTriage ? "tsn-pill-btn" : "primary"
						})), h("div", { className: "small muted" }, activeTriage ? activeTriage.summary : String(item.description || item.title || "").trim() ? t("triageHelperIdleHint") : t("triageHelperEmptyHint")), activeTriage?.missingCapabilities?.length > 0 && h("div", { className: "small muted" }, activeTriage.missingCapabilities.join(" · ")), triageError && h("div", { className: "small error" }, triageError), activeTriage?.proposedTeam && h("div", { className: "row" }, button(creatingDraft ? t("dockCreatingDraft") : t("dockCreateDraftBtn"), createItemDraft, {
							disabled: busy || creatingDraft,
							className: activeTriage.verdict === "create_team" || !hasRealTeams ? "primary" : "tsn-pill-btn"
						}))), choose(t("teamVersion"), item.teamRevisionId ?? "", revisionOptions(data, "team"), (teamRevisionId) => {
							const picked = (data.teamRevisions ?? []).find((r) => r.id === teamRevisionId)?.team;
							const mapped = !item.workflowRevisionId && picked?.defaultPipelineId ? mapPipelineToWorkflowRevisionId(picked.defaultPipelineId, data.workflowRevisions) : "";
							setInitialCol("");
							patch({
								teamRevisionId: teamRevisionId || null,
								pendingTeamDraftId: "",
								...mapped ? { workflowRevisionId: mapped } : {}
							});
						}, t("noTeamUnassigned")), pickedKanbanCols.length > 0 && h("div", {
							className: "tsn-triage-card ok small",
							"data-item-kanban-preview": "true"
						}, `${t("kanbanItemPreview")} ${pickedKanbanCols.map((c) => `${c.title} (${c.role})`).join(" → ")}`), !record.id && pickedKanbanCols.length > 0 && h("label", null, t("initialColumnLabel"), h("select", {
							"data-item-initial-column": "true",
							disabled: busy,
							value: effectiveInitialCol,
							onChange: (event) => setInitialCol(event.target.value)
						}, h("option", { value: "" }, t("initialColumnBacklog")), ...pickedKanbanCols.map((c) => h("option", {
							key: c.id,
							value: `col:${c.id}`
						}, `${c.title} (${c.role})${c.autoStart !== false ? " ▶" : ""}`)))), pickedKanbanCols.length === 0 && choose(t("flowVersion"), item.workflowRevisionId ?? "", revisionOptions(data, "workflow"), (workflowRevisionId) => patch({ workflowRevisionId }), t("noWorkflow")), pickedKanbanCols.length === 0 && renderStageChain({
							pipelineId: pickedTeamRev?.team?.defaultPipelineId || "preset:quick",
							workflowRevisionId: item.workflowRevisionId || mapPipelineToWorkflowRevisionId(pickedTeamRev?.team?.defaultPipelineId, data.workflowRevisions),
							workflowRevisions: data.workflowRevisions,
							teamObj: pickedTeamRev?.team
						}), (() => {
							const teamMode = pickedTeamRev?.team?.policy?.mode;
							if (!teamMode || teamMode === "trusted-exec") return null;
							const hasCleanupCmd = Boolean(item.git?.enabled && String(item.git?.cleanupCommand ?? "").trim());
							const wfId = item.workflowRevisionId || mapPipelineToWorkflowRevisionId(pickedTeamRev?.team?.defaultPipelineId, data.workflowRevisions);
							const wfRev = (data.workflowRevisions ?? []).find((r) => r.id === wfId);
							const hasCheckCmd = Boolean((wfRev?.workflow?.stages ?? []).some((s) => String(s?.checkCommand ?? "").trim()) || (wfRev?.workflow?.nodes ?? []).some((n) => String(n?.config?.checkCommand ?? "").trim()));
							if (!hasCleanupCmd && !hasCheckCmd) return null;
							return h("div", {
								className: "tsn-triage-card warn small",
								"data-item-policy-warn": "true"
							}, t("trustedExecPolicyHint"));
						})(), field(t("priority"), item.priority ?? 5, (priority) => patch({ priority }), {
							type: "number",
							min: 0,
							max: 9
						}), area(t("context"), item.context?.text ?? "", (text) => patch({ context: {
							...item.context,
							text
						} })), area(t("files"), (item.context?.files ?? []).join("\n"), (value) => patch({ context: {
							...item.context,
							files: value.split("\n").map((item) => item.trim()).filter(Boolean)
						} })), h("p", { className: "small muted" }, t("readManifest")), !embeddedInDrawer && error && h("p", {
							className: "error",
							role: "alert"
						}, error), h("div", { className: embeddedInDrawer ? "tsn-sticky-footer" : "row" }, embeddedInDrawer && error && h("div", {
							className: "tsn-triage-card err",
							role: "alert",
							style: {
								maxHeight: "110px",
								overflow: "auto",
								padding: "6px 10px",
								margin: 0,
								gap: "4px"
							}
						}, h("p", {
							className: "error small",
							style: { margin: 0 }
						}, error)), h("div", { className: embeddedInDrawer ? "tsn-sticky-footer-actions" : "row" }, embeddedInDrawer && button(t("close"), close, { disabled: busy }), button(t("saveAndStartItem"), () => work(async () => {
							const liveRec = persistedRecordRef.current ?? record;
							const liveItem = latestItemRef.current?.item ?? item;
							const wasNew = !liveRec.id;
							const saved = await call("save_item", {
								...liveRec.id ? { id: liveRec.id } : {},
								expectedRevision: liveRec.revision ?? 0,
								item: cleanItem(liveItem)
							});
							let targetRev = saved?.revision ?? liveRec.revision;
							if (saved?.id) {
								const nextRec = {
									id: saved.id,
									revision: saved.revision,
									initialStatus: saved.status,
									item: cleanItem(saved)
								};
								persistedRecordRef.current = nextRec;
								if (mountedRef.current) setRecord(nextRec);
								onItemPersisted?.(saved);
							}
							if (wasNew && effectiveInitialCol && saved?.id) {
								const moved = await call("move_item", {
									id: saved.id,
									expectedRevision: saved.revision,
									status: effectiveInitialCol
								});
								const movedItem = moved?.item ?? moved;
								if (movedItem?.revision !== void 0) {
									targetRev = movedItem.revision;
									const movedRec = {
										id: saved.id,
										revision: movedItem.revision,
										initialStatus: movedItem.status ?? effectiveInitialCol,
										item: cleanItem(movedItem)
									};
									persistedRecordRef.current = movedRec;
									if (mountedRef.current) setRecord(movedRec);
									onItemPersisted?.(movedItem);
								} else targetRev = moved?.revision ?? targetRev;
								await reload();
								if (moved?.triggeredRunId || moved?.activeRunId) {
									const runId = moved.triggeredRunId ?? moved.activeRunId;
									if (typeof onStarted === "function") await onStarted({ id: runId });
									else (onSaved ?? onClose)();
									return t("saved");
								}
							}
							const started = await call("start_item", {
								id: saved?.id ?? liveRec.id,
								expectedRevision: targetRev,
								idempotencyKey: identifier("save-start")
							});
							await reload();
							if (typeof onStarted === "function") await onStarted(started.run ?? started);
							else (onSaved ?? onClose)();
							return t("saved");
						}), {
							disabled: busy || !item.teamRevisionId,
							"data-save-and-start-item": "true"
						}), button(t("saveItem"), () => work(async () => {
							const liveRec = persistedRecordRef.current ?? record;
							const liveItem = latestItemRef.current?.item ?? item;
							const wasNew = !liveRec.id;
							const saved = await call("save_item", {
								...liveRec.id ? { id: liveRec.id } : {},
								expectedRevision: liveRec.revision ?? 0,
								item: cleanItem(liveItem)
							});
							if (saved?.id) {
								const nextRec = {
									id: saved.id,
									revision: saved.revision,
									initialStatus: saved.status,
									item: cleanItem(saved)
								};
								persistedRecordRef.current = nextRec;
								if (mountedRef.current) setRecord(nextRec);
								onItemPersisted?.(saved);
							}
							if (wasNew && effectiveInitialCol && saved?.id) try {
								await call("move_item", {
									id: saved.id,
									expectedRevision: saved.revision,
									status: effectiveInitialCol
								});
							} catch (moveErr) {
								let fresh = (await reload().catch(() => null))?.items?.find?.((it) => it.id === saved.id) ?? null;
								if (!fresh) fresh = (await call("catalog").catch(() => null))?.items?.find?.((it) => it.id === saved.id) ?? null;
								if (fresh) {
									setRecord((prev) => !prev || !prev.id || prev.id === saved.id ? {
										id: fresh.id,
										revision: fresh.revision,
										initialStatus: fresh.status,
										item: cleanItem(fresh)
									} : prev);
									onItemPersisted?.(fresh);
								}
								throw new Error(`${t("itemSavedMoveFailed")} ${humanError(moveErr)}`);
							}
							await reload();
							(onSaved ?? onClose)();
							return t("saved");
						}), {
							disabled: busy,
							className: "primary"
						}))));
					}
					function RunViewer({ record, artifacts, messages, executions, pendingCommands, actions, busy, work, refresh, onClose, fixRouteChoices, onFixRouteAndRetry, onOpenSession, onCloneItem = null, onMoveItem = null, onStopAndBacklog = null, onCancelItem = null, onConfirm = null, itemRuns = [], onSelectRun = null, item = null, itemActions = null, waitingChat = null, onRunUpdated = null, embeddedInDrawer = false }) {
						const [decision, setDecision] = React.useState("");
						const [reconciled, setReconciled] = React.useState(false);
						const [reconciliationEvidence, setReconciliationEvidence] = React.useState("");
						const [reconciliationMode, setReconciliationMode] = React.useState("retry");
						const [message, setMessage] = React.useState("");
						const [target, setTarget] = React.useState("lead");
						const [kind, setKind] = React.useState("question");
						const [selectedArtifact, setSelectedArtifact] = React.useState(null);
						const [compareRunId, setCompareRunId] = React.useState("");
						const [showRework, setShowRework] = React.useState(false);
						const [reworkNotes, setReworkNotes] = React.useState("");
						const [reworkTarget, setReworkTarget] = React.useState("");
						const run = record;
						const serverActions = actions;
						const [detailsTab, setDetailsTab] = React.useState("overview");
						const detailsId = React.useId();
						const [selectedFixRoute, setSelectedFixRoute] = React.useState("");
						const confirmInViewer = async (msg, title = t("confirmCancelBtn")) => {
							if (typeof onConfirm === "function") return Boolean(await onConfirm({
								title,
								message: msg,
								danger: true
							}));
							if (typeof window?.confirm === "function") return Boolean(window.confirm(msg));
							return false;
						};
						const isHistoricalRun = Boolean(item && (item.activeRunId && item.activeRunId !== run.id || !item.activeRunId && Array.isArray(item.history) && item.history.length > 0 && item.history.at(-1) !== run.id));
						const runAttemptIds = Array.isArray(itemRuns) ? itemRuns.map((r) => r.id) : [];
						const historyAttemptIds = Array.isArray(item?.history) ? [...item.history].reverse() : [];
						const normalizedAttemptIds = [...new Set([
							run.id,
							...runAttemptIds,
							...historyAttemptIds
						].filter(Boolean))];
						const tree = buildStageTaskTree(run, executions);
						const gateRows = [];
						const isOpenableSid = (id) => {
							const s = String(id ?? "").trim();
							return Boolean(s && !s.startsWith("team-studio-next-") && !s.startsWith("team-studio-"));
						};
						const sessionMap = /* @__PURE__ */ new Map();
						for (const s of run.executionSessions ?? []) if (isOpenableSid(s?.sessionId) && !sessionMap.has(s.sessionId)) sessionMap.set(s.sessionId, {
							sessionId: s.sessionId,
							label: s.role || s.member || "chat"
						});
						for (const [k, sid] of Object.entries(item?.roleSessions ?? {})) if (isOpenableSid(sid) && !sessionMap.has(sid)) sessionMap.set(sid, {
							sessionId: sid,
							label: k === "primary" ? t("openSessionDialog") : k
						});
						const sessionPills = [...sessionMap.values()];
						const primarySession = isOpenableSid(waitingChat?.sessionId) ? waitingChat.sessionId : sessionPills.at(-1)?.sessionId ?? "";
						const uncertain = run.status === "recovery_required" && (String(run.error ?? "").includes("UNCERTAIN_EFFECT") || Object.values(run.nodes).some((node) => String(node.error ?? "").includes("UNCERTAIN_EFFECT")));
						const needsReconcile = run.status === "recovery_required";
						const hasTransportFailure = run.status === "failed" && /DeepSeek Messages transport failed|deepseek-account\//i.test(`${run.error ?? ""}\n${Object.values(run.nodes ?? {}).map((node) => node?.error ?? "").join("\n")}`);
						const chosenFixRoute = selectedFixRoute || fixRouteChoices?.[0]?.value || "";
						React.useEffect(() => {
							setSelectedArtifact(null);
						}, [run.id]);
						React.useEffect(() => {
							if (!selectedArtifact?.id) return void 0;
							const latest = (artifacts ?? []).find((a) => a.id === selectedArtifact.id);
							if (!latest) {
								setSelectedArtifact(null);
								return;
							}
							if (latest.revision !== selectedArtifact.revision) {
								let cancelled = false;
								call("artifact_get", { id: latest.id }).then((fresh) => {
									if (!cancelled) setSelectedArtifact(fresh);
								}).catch(() => {});
								return () => {
									cancelled = true;
								};
							}
						}, [artifacts]);
						React.useEffect(() => {
							setReconciled(false);
							setReconciliationEvidence("");
							setShowRework(false);
							setReworkNotes("");
							setReworkTarget("");
							setCompareRunId("");
						}, [run.id]);
						const isRuLocale = t("lead") === "Координатор";
						const localizeLabel = (id, rawLabel) => typeof localizedStageTitle === "function" ? localizedStageTitle({
							id,
							title: rawLabel
						}, isRuLocale) : rawLabel || id;
						const formatErr = (reason) => typeof humanError === "function" ? humanError(reason) : String(reason ?? "");
						const nodeRows = tree.stages.map((stage) => {
							const node = run.snapshot.workflow.nodes.find((value) => value.id === stage.nodeId);
							if (!node) return null;
							const nodeTitle = localizeLabel(node.id, node.label || node.id);
							const state = run.nodes[node.id];
							const actions = node.type === "approval" && state?.status === "waiting_input" ? h("div", null, h("p", null, node.config.prompt), field(t("decision"), decision, setDecision), h("div", { className: "row" }, ...[true, false].map((approved) => button(t(approved ? "approve" : "reject"), () => work(async () => {
								await call("decide", {
									runId: run.id,
									nodeId: node.id,
									attemptId: state.attemptId,
									inputHash: state.inputHash,
									approved,
									...decision ? { content: decision } : {}
								});
								await refresh();
							}), {
								key: String(approved),
								disabled: busy || !state.attemptId || !state.inputHash,
								className: approved ? "primary" : "danger"
							})))) : null;
							if (actions) gateRows.push(h("section", {
								className: "card",
								key: stage.id
							}, h("h3", null, nodeTitle), actions));
							if (node.type === "team" && state?.status === "waiting_input" && state?.waitingInput?.kind === "team-plan") gateRows.push(h(PlanReview, {
								key: `plan-${stage.id}`,
								run,
								node,
								state,
								busy,
								serverAction: serverActions?.decisions?.find((action) => action.nodeId === node.id),
								onDecision: (payload) => work(async () => {
									await call("decide", payload);
									await refresh();
								})
							}));
							return h("div", {
								className: "run-node",
								key: stage.id,
								"data-status": state?.status
							}, h("div", { className: "row between" }, h("strong", null, nodeTitle), h("span", { className: "badge" }, status(state?.status ?? "pending"))), h("p", { className: "small muted" }, `${t(`node_${node.type}`)} · ${state?.attempt ?? 0} · ${state?.attemptId ?? ""}`), state?.error && h("pre", { className: "error" }, state.error), state?.output !== void 0 && h("details", null, h("summary", null, t("result")), h("pre", null, bounded(state.output))), ...stage.executions.map((execution) => h("div", {
								className: "card",
								key: execution.id
							}, h("p", { className: "small muted" }, execution.stale ? t("staleExecution") : execution.executionId), execution.tasks.length ? execution.tasks.map((task) => h("div", {
								key: task.id,
								className: "run-node"
							}, h("strong", null, task.taskId), h("span", { className: "badge" }, status(task.status)), task.invalid && h("pre", { className: "error" }, bounded(task.warnings)))) : h("p", { className: "small muted" }, t("noInnerTasks")))));
						});
						if (needsReconcile && gateRows.length === 0) gateRows.push(h("section", {
							className: "card stack",
							key: "recovery-gate",
							"data-recovery-gate": run.id
						}, h("strong", { className: "small" }, t("recoveryAwaitDecision")), h("p", {
							className: "small muted",
							style: { margin: 0 }
						}, t("recoveryResumeHint"))));
						const runBadgeCls = run.status === "succeeded" ? "badge badge-ok" : run.status === "running" ? "badge badge-info" : [
							"waiting_input",
							"paused",
							"recovery_required"
						].includes(run.status) ? "badge badge-warn" : ["failed", "cancelled"].includes(run.status) ? "badge badge-danger" : "badge";
						const effectiveItemStatus = item ? item.status === "running" && run.status === "recovery_required" ? "blocked" : item.status : "";
						const itemColLabel = item ? typeof effectiveItemStatus === "string" && effectiveItemStatus.startsWith("col:") ? (run.snapshot?.team?.kanbanColumns ?? []).find((c) => `col:${c.id}` === effectiveItemStatus)?.title || effectiveItemStatus.slice(4) : status(effectiveItemStatus) : "";
						const summaryStatusText = run.status === "recovery_required" ? status("recovery_required") : waitingChat ? t("waitingChatShort") : run.status === "waiting_input" ? status("waiting_input") : item?.status === "done" ? t("status_done") : item?.status?.startsWith?.("col:") && run.status === "succeeded" ? `${itemColLabel} · ${status("succeeded")}` : run.status === "succeeded" ? t("status_review") : status(run.status);
						const canReturnBacklog = Boolean(item && !item.activeRunId && item.status !== "backlog" && itemActions?.move?.targets?.includes("backlog") && typeof onMoveItem === "function");
						const canStopToBacklog = Boolean(item && item.status !== "backlog" && serverActions?.stop?.allowed === true && typeof onStopAndBacklog === "function");
						const resumeActionBlockedReason = needsReconcile ? reconciliationMode !== "abandon" ? serverActions?.reconcile?.retryReason || null : null : serverActions?.resume?.reason || null;
						const hasCwdConflict = serverActions?.reconcile?.retryReason === "CWD_WRITE_CONFLICT" || !needsReconcile && serverActions?.resume?.reason === "CWD_WRITE_CONFLICT" || itemActions?.continueStage?.reason === "CWD_WRITE_CONFLICT";
						const interruptedStageTitle = itemActions?.continueStage ? localizeLabel(itemActions.continueStage.interruptedNodeId, itemActions.continueStage.interruptedLabel) : "";
						const nextStageTitle = itemActions?.continueStage?.nextLabel ? localizeLabel(itemActions.continueStage.nextNodeId, itemActions.continueStage.nextLabel) : "";
						const runElapsedSec = run.createdAt ? Math.max(0, Math.round(((run.updatedAt ?? Date.now()) - run.createdAt) / 1e3)) : null;
						const runTokens = Number(run.budget?.totalTokens ?? 0);
						const tabKeys = [
							"overview",
							"tasks",
							"messages",
							"artifacts",
							"history"
						];
						const timelineEntries = (run.snapshot?.workflow?.nodes ?? []).filter((node) => !["start", "end"].includes(node.type)).map((node, idx) => {
							const st = run.nodes?.[node.id] ?? {};
							return {
								id: node.id,
								index: idx + 1,
								title: localizeLabel(node.id, node.label || node.id),
								type: node.type,
								status: st.status ?? "pending",
								attempt: st.attempt ?? 0,
								error: st.error ?? ""
							};
						});
						const renderResultBlock = () => {
							if (run.result === void 0) return null;
							const readable = typeof run.result === "string" ? run.result : run.result && typeof run.result === "object" ? String(run.result.summary ?? run.result.result ?? run.result.message ?? "") : "";
							const showFormatted = Boolean(readable.trim());
							const isObj = run.result && typeof run.result === "object";
							return h("div", {
								className: "tsn-triage-card ok stack",
								"data-run-result-block": "true",
								style: { gap: "6px" }
							}, h("div", { className: "row between" }, h("h3", { style: { margin: 0 } }, t("result")), h("div", {
								className: "row",
								style: { gap: "4px" }
							}, runElapsedSec !== null && h("span", {
								className: "badge",
								"data-run-duration": String(runElapsedSec)
							}, `⏱ ${runElapsedSec}s`), runTokens > 0 && h("span", {
								className: "badge",
								"data-run-tokens": String(runTokens)
							}, `🪙 ${runTokens}`))), showFormatted ? h("div", { style: {
								whiteSpace: "pre-wrap",
								overflowWrap: "anywhere",
								lineHeight: 1.5
							} }, bounded(readable)) : h("pre", null, bounded(run.result)), isObj && showFormatted && h("details", { className: "small muted" }, h("summary", null, t("rawJsonLabel")), h("pre", null, bounded(run.result))));
						};
						const targetExportDir = run.git?.worktreePath || run.snapshot?.item?.cwd || "";
						const targetExportBranch = run.git?.branch || "";
						return h("section", { className: "card stack" }, h("div", { className: "row between" }, h("div", null, !embeddedInDrawer && h("h2", null, run.snapshot.item.title), h("div", {
							className: "row",
							style: { gap: "6px" }
						}, h("span", { className: runBadgeCls }, status(run.status)), h("span", {
							className: "badge",
							"data-attempt-id": run.id
						}, `${t("attemptLabel")}${run.reworkRound ? ` #${run.reworkRound}` : ""}`), itemColLabel && h("span", { className: "badge badge-info" }, `${t("cardStageBadgePrefix")} ${itemColLabel}`), h("span", { className: "badge" }, t(run.snapshot.executionBackend?.id === "session-first-v1" ? "sessionFirstBackend" : run.snapshot.executionBackend?.id === "agent-teams-studio-v1" ? "nativeBackend" : "legacyBackend")))), !embeddedInDrawer && button(t("close"), onClose)), normalizedAttemptIds.length > 1 && typeof onSelectRun === "function" && h("div", {
							className: "row",
							style: {
								gap: "8px",
								alignItems: "center"
							}
						}, h("span", { className: "small muted" }, `${t("attemptLabel")}:`), h("select", {
							"data-attempt-switcher": "true",
							"aria-label": t("attemptLabel"),
							value: run.id,
							disabled: busy,
							style: {
								width: "auto",
								minWidth: "210px"
							},
							onChange: (event) => {
								if (event.target.value && event.target.value !== run.id) onSelectRun(event.target.value);
							}
						}, ...normalizedAttemptIds.map((rid, idx) => {
							const rObj = (Array.isArray(itemRuns) ? itemRuns : []).find((r) => r.id === rid);
							const rStatus = rObj ? status(rObj.status) : "";
							return h("option", {
								key: rid,
								value: rid
							}, `${t("attemptLabel")} #${normalizedAttemptIds.length - idx}${rStatus ? ` · ${rStatus}` : ""}${rid === run.id ? " (current)" : ""}`);
						}))), isHistoricalRun && h("div", {
							className: "tsn-triage-card warn small",
							"data-historical-run-banner": run.id
						}, t("historicalRunHint")), h("p", { className: "run-summary" }, summaryStatusText), h("div", {
							className: "row",
							style: { gap: "6px" }
						}, primarySession && typeof onOpenSession === "function" && button(t("openSessionDialog"), () => onOpenSession(primarySession), {
							className: "primary tsn-pill-btn",
							"data-run-open-session": primarySession
						}), !isHistoricalRun && canReturnBacklog && button(t("returnToBacklogBtn"), () => work(() => onMoveItem("backlog")), {
							disabled: busy,
							className: "tsn-pill-btn",
							"data-run-return-backlog": item.id
						}), !isHistoricalRun && canStopToBacklog && button(t("stopAndBacklogBtn"), () => {
							const p = (async () => {
								if (await confirmInViewer(t("stopConfirm"), t("stopAndBacklogBtn"))) return work(() => onStopAndBacklog());
							})();
							if ((typeof document === "undefined" || typeof document?.createElement !== "function") && (typeof window !== "undefined" ? typeof window?.confirm === "function" : typeof globalThis.window?.confirm === "function")) return p;
						}, {
							disabled: busy,
							className: "danger tsn-pill-btn",
							"data-run-stop-to-backlog": run.id
						}), !isHistoricalRun && item && !item.archivedAt && !["done", "blocked"].includes(item.status) && typeof onCancelItem === "function" && button(t("cancelItemBtn"), () => {
							const p = (async () => {
								if (await confirmInViewer(t("cancelItemConfirm"), t("cancelItemBtn"))) return work(() => onCancelItem(item));
							})();
							if ((typeof document === "undefined" || typeof document?.createElement !== "function") && (typeof window !== "undefined" ? typeof window?.confirm === "function" : typeof globalThis.window?.confirm === "function")) return p;
						}, {
							disabled: busy,
							className: "danger tsn-pill-btn",
							"data-cancel-item": item.id
						}), typeof onCloneItem === "function" && button(t("cloneFromRunBtn"), onCloneItem, {
							className: "tsn-pill-btn",
							"data-run-clone-item": run.itemId || run.id
						}), button(t("refresh"), () => work(refresh), {
							disabled: busy,
							className: "tsn-pill-btn"
						}), !isHistoricalRun && button(t("pause"), () => work(async () => {
							await callRunControl(call, "pause_run", run);
							await refresh();
						}), {
							disabled: busy || serverActions?.pause?.allowed !== true,
							title: serverActions?.pause?.reason ? formatErr(serverActions.pause.reason) : void 0,
							className: "tsn-pill-btn"
						}), !isHistoricalRun && button(t(needsReconcile ? "reconcileAction" : "resume"), () => work(async () => {
							await call(needsReconcile ? "reconcile_run" : "resume_run", {
								id: run.id,
								expectedRevision: run.revision,
								...needsReconcile ? {
									reconciled: true,
									evidence: reconciliationEvidence.trim(),
									mode: reconciliationMode
								} : {}
							});
							await refresh();
						}), {
							disabled: busy || (needsReconcile ? serverActions?.reconcile?.allowed : serverActions?.resume?.allowed) !== true || Boolean(resumeActionBlockedReason) || needsReconcile && (!reconciled || !reconciliationEvidence.trim()),
							title: resumeActionBlockedReason ? formatErr(resumeActionBlockedReason) : needsReconcile && serverActions?.reconcile?.reason ? formatErr(serverActions.reconcile.reason) : void 0,
							className: "tsn-pill-btn"
						}), !isHistoricalRun && button(t("stop"), () => {
							const p = (async () => {
								if (await confirmInViewer(t("stopConfirm"), t("stop"))) return work(async () => {
									await callRunControl(call, "stop_run", run);
									await refresh();
								});
							})();
							if ((typeof document === "undefined" || typeof document?.createElement !== "function") && (typeof window !== "undefined" ? typeof window?.confirm === "function" : typeof globalThis.window?.confirm === "function")) return p;
						}, {
							disabled: busy || serverActions?.stop?.allowed !== true,
							title: serverActions?.stop?.reason ? formatErr(serverActions.stop.reason) : void 0,
							className: "danger tsn-pill-btn"
						})), hasCwdConflict && h("div", {
							className: "tsn-triage-card warn small",
							"data-run-cwd-conflict": run.id
						}, `⚠ ${formatErr("CWD_WRITE_CONFLICT")}`), sessionPills.length > 1 && typeof onOpenSession === "function" && h("div", {
							className: "row",
							"data-stage-dialogs": "true"
						}, h("span", { className: "small muted" }, `${t("roleDialogs")}:`), ...sessionPills.map((entry) => button(`💬 ${entry.label} ↗`, () => onOpenSession(entry.sessionId), {
							key: entry.sessionId,
							className: "tsn-pill-btn"
						}))), !isHistoricalRun && waitingChat && typeof onOpenSession === "function" && h("div", {
							className: "tsn-triage-card warn",
							"data-waiting-chat-banner": "true"
						}, h("span", { className: "small" }, waitingChat.question || waitingChat.tool ? `${t("waitingChatNotice")} (${waitingChat.question || waitingChat.tool})` : t("waitingChatNotice")), h("div", { className: "row" }, button(t("openWaitingChat"), () => onOpenSession(waitingChat.sessionId || primarySession), { className: "primary" }))), !isHistoricalRun && hasTransportFailure && typeof onFixRouteAndRetry === "function" && Array.isArray(fixRouteChoices) && fixRouteChoices.length > 0 && h("div", {
							className: "tsn-triage-card warn",
							"data-fix-transport-card": "true"
						}, h("span", { className: "small" }, t("transportFixHint")), h("div", { className: "row" }, h("select", {
							value: chosenFixRoute,
							onChange: (event) => setSelectedFixRoute(event.target.value),
							disabled: busy,
							style: {
								flex: "1 1 220px",
								maxWidth: "340px"
							}
						}, ...fixRouteChoices.map((choice) => h("option", {
							key: choice.value,
							value: choice.value
						}, choice.label))), button(t("transportFixBtn"), () => work(() => onFixRouteAndRetry(chosenFixRoute)), {
							disabled: busy,
							className: "primary",
							"data-fix-transport-retry": "true"
						}))), !isHistoricalRun && item && !uncertain && itemActions?.continueStage?.allowed === true && h("div", {
							className: `tsn-triage-card ${itemActions.continueStage.hasChatTurn ? "ok" : "warn"} stack`,
							"data-continue-stage-banner": itemActions.continueStage.interruptedNodeId
						}, h("span", { className: "small" }, `${t(itemActions.continueStage.hasChatTurn ? "continueBannerWithChat" : "continueBannerInterrupted")} «${interruptedStageTitle}»`), h("div", { className: "row" }, !itemActions.continueStage.checkGateFailed && Boolean(itemActions.continueStage.hasChatTurn) && button(nextStageTitle ? `${t("continueAdoptRunBtn")} «${nextStageTitle}»` : t("continueAdoptFinishBtn"), () => work(async () => {
							const next = await call("continue_item", {
								id: item.id,
								expectedRevision: item.revision,
								adoptChatTurn: true
							});
							if (onRunUpdated) await onRunUpdated(next?.run ?? next);
							else await refresh();
						}), {
							disabled: busy,
							className: "primary",
							"data-run-continue-adopt": itemActions.continueStage.interruptedNodeId
						}), button(`${t("continueRetryStageBtn")} «${interruptedStageTitle}»`, () => work(async () => {
							const next = await call("continue_item", {
								id: item.id,
								expectedRevision: item.revision,
								adoptChatTurn: false
							});
							if (onRunUpdated) await onRunUpdated(next?.run ?? next);
							else await refresh();
						}), {
							disabled: busy,
							className: itemActions.continueStage.hasChatTurn ? "tsn-pill-btn" : "primary",
							"data-run-continue-retry": itemActions.continueStage.interruptedNodeId
						}))), !isHistoricalRun && needsReconcile && h("div", {
							className: "stack",
							"data-recovery-controls": run.id
						}, h("p", { className: "error small" }, t("reconcileWarning")), choose(t("reconciliationMode"), reconciliationMode, [{
							value: "retry",
							label: t("retryVerified")
						}, {
							value: "abandon",
							label: t("abandonVerified")
						}], (value) => setReconciliationMode(value || "retry")), area(t("reconcileEvidence"), reconciliationEvidence, setReconciliationEvidence, { maxLength: 8e3 }), h("label", { className: "check" }, h("input", {
							type: "checkbox",
							checked: reconciled,
							onChange: (event) => setReconciled(event.target.checked)
						}), t("reconcile"))), h("nav", {
							className: "tabs",
							role: "tablist",
							"aria-label": t("run")
						}, ...tabKeys.map((tab, tIdx) => button(t(tab), () => setDetailsTab(tab), {
							key: tab,
							role: "tab",
							id: `tsn-${detailsId}-tab-${tab}`,
							"aria-controls": `tsn-${detailsId}-panel-${tab}`,
							"aria-selected": detailsTab === tab,
							className: detailsTab === tab ? "selected" : "",
							onKeyDown: (event) => {
								let nextIdx = -1;
								if (event.key === "ArrowRight") nextIdx = (tIdx + 1) % tabKeys.length;
								else if (event.key === "ArrowLeft") nextIdx = (tIdx - 1 + tabKeys.length) % tabKeys.length;
								else if (event.key === "Home") nextIdx = 0;
								else if (event.key === "End") nextIdx = tabKeys.length - 1;
								if (nextIdx >= 0) {
									event.preventDefault();
									const nextTab = tabKeys[nextIdx];
									setDetailsTab(nextTab);
									try {
										document.getElementById(`tsn-${detailsId}-tab-${nextTab}`)?.focus?.();
									} catch {}
								}
							}
						}))), !isHistoricalRun && h("section", {
							className: "stack",
							"aria-label": t("awaitingYou")
						}, h("h3", null, t("awaitingYou")), ...gateRows, !gateRows.length && !pendingCommands.some((command) => command.status === "pending") && h("p", { className: "small muted" }, t("noPendingActions")), ...pendingCommands.filter((command) => command.status === "pending").map((command) => h("section", {
							className: "card",
							key: command.id
						}, h("h3", null, t("commandApproval")), h("p", { className: "error small" }, t("commandWarning")), h("p", { className: "small muted" }, `${command.nodeId} · ${command.attemptId}`), h("pre", null, command.cwd), h("pre", null, command.command), h("div", { className: "row" }, ...[true, false].map((approved) => button(t(approved ? "approve" : "reject"), () => work(async () => {
							await call("approve_command", {
								id: command.id,
								approved
							});
							await refresh();
						}), {
							key: String(approved),
							disabled: busy,
							className: approved ? "danger" : ""
						})))))), h("div", {
							role: "tabpanel",
							id: `tsn-${detailsId}-panel-${detailsTab}`,
							"aria-labelledby": `tsn-${detailsId}-tab-${detailsTab}`,
							"data-details-tab": detailsTab
						}, detailsTab === "tasks" && h(React.Fragment, null, ...nodeRows, (tree.warnings.length > 0 || tree.orphans.length > 0) && h("details", null, h("summary", null, t("projectionWarnings")), h("pre", null, bounded({
							warnings: tree.warnings,
							orphans: tree.orphans
						})))), detailsTab === "overview" && h(React.Fragment, null, run.error && h("div", {
							className: "tsn-triage-card err stack",
							"data-run-error-banner": "true"
						}, h("pre", {
							className: "error tsn-log-pre",
							style: { margin: 0 }
						}, run.error), (() => {
							const checkArt = [...artifacts ?? []].reverse().find((a) => a.author === "host-check");
							return checkArt ? h("div", { className: "row" }, button(t("checkLogBtn"), () => work(async () => {
								setSelectedArtifact(await call("artifact_get", { id: checkArt.id }));
								setDetailsTab("artifacts");
							}), {
								className: "tsn-pill-btn",
								disabled: busy,
								"data-open-check-log": "true"
							})) : null;
						})()), !run.error && (() => {
							const checkArt = [...artifacts ?? []].reverse().find((a) => a.author === "host-check");
							if (!checkArt) return null;
							return h("div", {
								className: "tsn-triage-card ok",
								"data-run-check-ok": "true"
							}, h("div", { className: "row between" }, h("span", { className: "badge badge-ok" }, t("bsCheckPassBadge")), button(t("checkLogBtn"), () => work(async () => {
								setSelectedArtifact(await call("artifact_get", { id: checkArt.id }));
								setDetailsTab("artifacts");
							}), {
								className: "tsn-pill-btn",
								disabled: busy,
								"data-open-check-log": "true"
							})));
						})(), renderResultBlock(), !isHistoricalRun && item && (item.status !== "done" || itemActions?.rework?.allowed) && (itemActions?.accept?.allowed || itemActions?.rework?.allowed && !(run.status === "failed" && itemActions?.continueStage?.allowed)) && h("div", {
							className: "tsn-triage-card stack",
							"data-review-actions": item.id
						}, h("strong", { className: "small" }, t("reviewSectionTitle")), h("div", { className: "row" }, itemActions?.nextColumn && typeof onMoveItem === "function" && button(itemActions.nextColumn.title ? `→ ${itemActions.nextColumn.title}` : t("advanceToReviewBtn"), () => work(() => onMoveItem(itemActions.nextColumn.status)), {
							disabled: busy,
							"data-run-advance-column": itemActions.nextColumn.status
						}), itemActions?.accept?.allowed && item.status !== "done" && button(t("accept"), () => work(async () => {
							const accepted = await (typeof preserveActivePanelDuring === "function" ? preserveActivePanelDuring(() => call("accept_item", {
								id: item.id,
								expectedRevision: item.revision,
								runId: run.id
							})) : call("accept_item", {
								id: item.id,
								expectedRevision: item.revision,
								runId: run.id
							}));
							await refresh();
							if (accepted?.worktreeState?.cleanupResult && !accepted.worktreeState.cleanupResult.ok) return t("cleanupFailedNotice");
							return t("acceptedNotice");
						}), {
							disabled: busy,
							className: "primary",
							"data-run-accept": item.id
						}), itemActions?.rework?.allowed && button(t("reworkBtn"), () => setShowRework(!showRework), {
							disabled: busy,
							"data-run-rework-toggle": item.id
						})), showRework && h("div", { className: "stack" }, (run.snapshot?.team?.kanbanColumns?.length ?? 0) > 0 && h("label", null, t("reworkTargetColumn"), h("select", {
							"data-rework-target-column": "true",
							value: reworkTarget,
							onChange: (event) => setReworkTarget(event.target.value)
						}, h("option", { value: "" }, t("reworkCurrentStage")), ...run.snapshot.team.kanbanColumns.map((c) => h("option", {
							key: c.id,
							value: `col:${c.id}`
						}, `${c.title} (${c.role})`)))), area(t("reworkInstructions"), reworkNotes, setReworkNotes, {
							maxLength: 8e3,
							"data-rework-notes": "true"
						}), h("div", { className: "row" }, button(t("reworkSubmit"), () => work(async () => {
							const nextRun = await call("rework_item", {
								id: item.id,
								expectedRevision: item.revision,
								instructions: reworkNotes.trim(),
								...reworkTarget ? { targetStatus: reworkTarget } : {},
								idempotencyKey: `rework-${Date.now()}`
							});
							setShowRework(false);
							setReworkNotes("");
							setReworkTarget("");
							if (typeof onRunUpdated === "function") await onRunUpdated(nextRun?.run ?? nextRun);
							else await refresh();
						}), {
							disabled: busy || !reworkNotes.trim(),
							className: "primary"
						})))), timelineEntries.length > 0 && h("div", {
							className: "stack",
							"data-run-timeline": "compact",
							style: {
								gap: "4px",
								padding: "8px 10px",
								borderRadius: "8px",
								border: "1px solid var(--dsw-alias-border-l1)"
							}
						}, h("strong", { className: "small" }, t("stageTimelineTitle")), h("div", {
							className: "row",
							style: {
								gap: "6px",
								flexWrap: "wrap"
							}
						}, ...timelineEntries.map((entry) => h("span", {
							key: entry.id,
							className: `badge ${entry.status === "succeeded" ? "badge-ok" : ["running", "waiting_input"].includes(entry.status) ? "badge-info" : entry.status === "failed" ? "badge-danger" : ""}`
						}, `${entry.index}. ${entry.title}: ${status(entry.status)}`)))), (() => {
							const g = run.git ?? item?.worktreeState;
							if (!g?.branch) return null;
							const summaryText = typeof run.result === "string" ? run.result : run.result ? JSON.stringify(run.result) : "";
							const mergePrompt = typeof buildClientMergePrompt === "function" ? buildClientMergePrompt({
								title: run.snapshot?.item?.title ?? "",
								cardId: item?.id ?? run.itemId ?? "",
								git: g,
								summary: summaryText
							}) : `git merge ${g.branch}`;
							const cleanupFailed = Boolean(g.cleanupResult && !g.cleanupResult.ok);
							return h("div", {
								className: `tsn-triage-card ${cleanupFailed ? "warn" : "ok"} stack`,
								"data-run-git-card": g.branch
							}, h("div", { className: "row between" }, h("div", { className: "row" }, h("strong", { className: "small" }, `🌿 ${g.branch}`), g.baseRef && h("span", { className: "badge" }, `← ${g.baseRef}`), Number.isInteger(g.commitsAhead) && h("span", { className: "badge badge-ok" }, `+${g.commitsAhead} ${t("commitsShort")}`), Number.isInteger(g.changedFilesCount) && g.changedFilesCount > 0 && h("span", { className: "badge" }, `${g.changedFilesCount} ${t("filesShort")}`), g.worktreeRemoved && h("span", { className: "badge" }, t("bsGitWtRemoved"))), h("div", { className: "row" }, button(t("bsGitCopyMerge"), async () => {
								if (typeof copyTextToClipboard === "function") await copyTextToClipboard(mergePrompt);
							}, {
								className: "tsn-pill-btn",
								"data-run-copy-merge": "true"
							}), item && !item.activeRunId && !g.worktreeRemoved && button(t("bsGitCleanupBtn"), () => work(async () => {
								const res = await call("git_cleanup_worktree", { itemId: item.id });
								await refresh();
								if (res && res.removed === false) throw new Error(res.reason === "DIRTY_WORKTREE" ? `${t("action_DIRTY_WORKTREE")} (${res.uncommittedCount ?? 0})` : String(res.reason || t("cleanupSkippedNotice")));
								if (res?.cleanupResult && !res.cleanupResult.ok) throw new Error(res.cleanupResult.timedOut ? `${t("bsGitCleanupFail")} (${t("bsTimeoutShort")})` : `${t("bsGitCleanupFail")} (exit ${res.cleanupResult.exitCode})`);
							}), {
								disabled: busy,
								className: "tsn-pill-btn",
								"data-run-cleanup-wt": item.id
							}))), !g.worktreeRemoved && g.worktreePath && h("code", {
								className: "small muted",
								style: { wordBreak: "break-all" }
							}, g.worktreePath), g.cleanupResult && h("div", { className: `small ${g.cleanupResult.ok ? "success" : "error"}` }, h("span", null, g.cleanupResult.ok ? t("bsGitCleanupOk") : g.cleanupResult.timedOut ? `${t("bsGitCleanupFail")} (${t("bsTimeoutShort")})` : `${t("bsGitCleanupFail")} (exit ${g.cleanupResult.exitCode})`), g.cleanupResult.outputTail && h("details", { style: { marginTop: "4px" } }, h("summary", null, t("outputSummary")), h("pre", { className: "tsn-log-pre" }, g.cleanupResult.outputTail))));
						})(), item?.lastChatTurn?.summary && h("div", {
							className: "tsn-triage-card ok stack",
							"data-last-chat-turn": "true"
						}, h("strong", { className: "small" }, t("lastChatNote")), h("pre", { style: { margin: 0 } }, bounded(item.lastChatTurn.summary)), typeof onOpenSession === "function" && isOpenableSid(item.lastChatTurn.sessionId) && h("div", { className: "row" }, button(t("openSessionDialog"), () => onOpenSession(item.lastChatTurn.sessionId), { className: "tsn-pill-btn" }))), !embeddedInDrawer && h("h3", null, run.snapshot.item.title), h("p", null, run.snapshot.item.description), h("h3", null, t("criteria")), h("pre", null, run.snapshot.item.criteria), h("p", null, `${t("currentTeam")}: ${run.snapshot.team?.name ?? run.snapshot.item.teamRevisionId}`), h("details", { className: "small muted" }, h("summary", null, t("technicalDetails")), h("p", null, "ID"), h("code", null, run.id), h("p", null, t("teamVersion")), h("code", null, run.snapshot.item.teamRevisionId), h("p", null, t("flowVersion")), h("code", null, run.snapshot.item.workflowRevisionId || t("noWorkflow")), h("p", null, t("inputHash")), h("code", null, run.inputHash)), executions.length > 0 && h("details", null, h("summary", null, t("executions")), h("pre", null, bounded(executions)))), detailsTab === "artifacts" && h("section", { className: "stack" }, h("h3", null, `${t("artifacts")} · ${artifacts.length}`), ...artifacts.map((artifact) => button(`${artifact.title} · v${artifact.revision} (${artifact.type})`, () => work(async () => setSelectedArtifact(await call("artifact_get", { id: artifact.id }))), {
							key: artifact.id,
							className: "list-button",
							disabled: busy
						})), selectedArtifact && h("div", { className: "stack" }, h("h3", null, `${selectedArtifact.title} · v${selectedArtifact.revision}`), h("p", { className: "small muted" }, `${selectedArtifact.author || ""} · ${selectedArtifact.contentHash}`), h("p", {
							className: "small muted",
							"data-openspec-target": targetExportDir
						}, `${t("openspecTargetPrefix")} ${targetExportDir}${targetExportBranch ? ` (${targetExportBranch})` : ""}`), h("pre", null, selectedArtifact.content), button(t("export"), () => {
							const p = (async () => {
								const targetNote = `${t("exportConfirm")}\n\n${t("openspecTargetPrefix")} ${targetExportDir}${targetExportBranch ? ` (${targetExportBranch})` : ""}`;
								if (await confirmInViewer(targetNote, t("export"))) return work(async () => {
									await call("export_openspec", {
										id: selectedArtifact.id,
										cwd: run.snapshot.item.cwd
									});
								});
							})();
							if ((typeof document === "undefined" || typeof document?.createElement !== "function") && (typeof window !== "undefined" ? typeof window?.confirm === "function" : typeof globalThis.window?.confirm === "function")) return p;
						}, { disabled: busy }))), detailsTab === "history" && h("div", { className: "stack" }, timelineEntries.length > 0 && h("section", {
							className: "stack",
							"data-run-timeline": "full"
						}, h("h3", null, t("stageTimelineTitle")), ...timelineEntries.map((entry) => h("div", {
							key: entry.id,
							className: "run-node",
							"data-status": entry.status
						}, h("div", { className: "row between" }, h("strong", null, `${entry.index}. ${entry.title}`), h("span", { className: "badge" }, status(entry.status))), entry.attempt > 0 && h("p", { className: "small muted" }, `${t("attemptLabel")}: ${entry.attempt}`), entry.error && h("pre", { className: "error" }, entry.error)))), Array.isArray(itemRuns) && itemRuns.length > 1 && h("details", { "data-run-compare": "true" }, h("summary", null, t("runCompareTitle")), choose(t("attemptLabel"), compareRunId || itemRuns.find((r) => r.id !== run.id)?.id || "", itemRuns.filter((r) => r.id !== run.id).map((r) => ({
							value: r.id,
							label: `${r.id.slice(0, 12)} · ${status(r.status)}`
						})), setCompareRunId), (() => {
							const other = itemRuns.find((r) => r.id === (compareRunId || itemRuns.find((r) => r.id !== run.id)?.id));
							if (!other) return null;
							return h("div", {
								className: "tsn-grid-3",
								style: { marginTop: "6px" }
							}, h("div", { className: "card stack" }, h("strong", null, `Current (${status(run.status)})`), h("pre", null, bounded(run.result ?? run.error ?? ""))), h("div", { className: "card stack" }, h("strong", null, `Other (${status(other.status)})`), h("pre", null, bounded(other.result ?? other.error ?? ""))));
						})()), h("details", { open: true }, h("summary", null, `${t("effects")} · ${(run.effectReceipts ?? []).length}`), h("p", { className: "small muted" }, t("effectEvidence")), ...(run.effectReceipts ?? []).map((effect) => h("div", {
							key: effect.id,
							className: "run-node"
						}, h("strong", null, `${effect.member} · ${effect.kind} · ${effect.nodeId}`), h("div", { className: "badge" }, t(effect.status === "completed" ? "effectCompleted" : effect.status === "unknown" ? "effectUnknown" : "effectPending")), h("pre", null, effect.target), h("code", null, effect.requestHash), effect.result && h("pre", null, pretty(effect.result)), effect.error && h("pre", { className: "error" }, effect.error)))), h("details", { open: true }, h("summary", null, t("events")), h("pre", null, bounded(run.events ?? [])))), detailsTab === "messages" && h("section", { className: "stack" }, h("h3", null, t("messages")), h("p", { className: "small muted" }, t("deliveryEvidence")), ...messages.map((entry, index) => {
							const evidence = buildMessageView(entry);
							return h("div", {
								key: entry.id ?? index,
								className: "run-node"
							}, h("strong", null, `${entry.from ?? ""} → ${entry.target ?? ""} · ${entry.kind ?? ""}`), h("div", { className: "badge" }, t(evidence.delivery === "accepted" ? "deliveryAccepted" : evidence.delivery === "unknown" || evidence.delivery === "failed" ? "deliveryUnknown" : "deliveryPending")), entry.messageId && h("code", null, entry.messageId), entry.error && h("pre", { className: "error" }, entry.error), h("pre", null, bounded(entry.content ?? entry)), evidence.warnings.length > 0 && h("p", { className: "small muted" }, t("projectionWarnings")));
						}), !isHistoricalRun && ACTIVE.includes(run.status) ? h(React.Fragment, null, choose(t("messageTarget"), target, [{
							value: "lead",
							label: t("lead")
						}, ...run.snapshot.workflow.nodes.filter((node) => ["role", "team"].includes(node.type)).map((node) => ({
							value: node.id,
							label: localizeLabel(node.id, node.label || node.id)
						}))], (value) => {
							if (value) setTarget(value);
						}), choose(t("messageKind"), kind, [
							"question",
							"answer",
							"blocker",
							"result"
						].map((value) => ({
							value,
							label: t(value)
						})), (value) => {
							if (value) setKind(value);
						}), area(t("message"), message, setMessage, { placeholder: t("sendMessagePlaceholder") }), h("div", { className: "row" }, button(t("send"), () => work(async () => {
							await call("send_run_message", {
								runId: run.id,
								target,
								kind,
								content: message
							});
							setMessage("");
							await refresh();
						}), { disabled: busy || !message.trim() }))) : h("p", {
							className: "small muted",
							"data-messages-terminal-hint": "true"
						}, t("messagesTerminalHint")))));
					}
					function Assistant({ teamRecord, flowRecord, busy, work, reload, onApplied, onConfirm = null, assistantState = null, setAssistantState = null, teamDirty = false, flowDirty = false, dirty = false }) {
						const [localPrompt, setLocalPrompt] = React.useState("");
						const [localProposal, setLocalProposal] = React.useState(null);
						const [localScope, setLocalScope] = React.useState("both");
						const [localStartedAt, setLocalStartedAt] = React.useState(0);
						const prompt = assistantState ? assistantState.prompt ?? "" : localPrompt;
						const setPrompt = (val) => setAssistantState ? setAssistantState((prev) => ({
							...prev ?? {},
							prompt: val
						})) : setLocalPrompt(val);
						const proposal = assistantState ? assistantState.proposal ?? null : localProposal;
						const setProposal = (val) => setAssistantState ? setAssistantState((prev) => {
							const cur = prev ?? {};
							const nextProp = typeof val === "function" ? val(cur.proposal ?? null) : val;
							return {
								...cur,
								proposal: nextProp,
								targetKey
							};
						}) : setLocalProposal(val);
						const scope = assistantState ? assistantState.scope ?? "both" : localScope;
						const setScope = (val) => setAssistantState ? setAssistantState((prev) => ({
							...prev ?? {},
							scope: val
						})) : setLocalScope(val);
						const startedAt = assistantState ? assistantState.startedAt ?? 0 : localStartedAt;
						const setStartedAt = (val) => setAssistantState ? setAssistantState((prev) => ({
							...prev ?? {},
							startedAt: val
						})) : setLocalStartedAt(val);
						const [nowTick, setNowTick] = React.useState(Date.now());
						const effectiveTeamDirty = Boolean(teamDirty || !flowDirty && dirty);
						const effectiveFlowDirty = Boolean(flowDirty || !teamDirty && dirty);
						const targetKey = JSON.stringify([teamRecord?.id ?? null, flowRecord?.id ?? null]);
						const targetRef = React.useRef(targetKey);
						targetRef.current = targetKey;
						const teamDirtyRef = React.useRef(effectiveTeamDirty);
						teamDirtyRef.current = effectiveTeamDirty;
						const flowDirtyRef = React.useRef(effectiveFlowDirty);
						flowDirtyRef.current = effectiveFlowDirty;
						const hasTarget = scope === "team" ? Boolean(teamRecord?.id) : scope === "workflow" ? Boolean(flowRecord?.id) : Boolean(teamRecord?.id || flowRecord?.id);
						const startBlocked = scope !== "workflow" && effectiveTeamDirty || scope !== "team" && effectiveFlowDirty;
						const appliesTeam = scope !== "workflow" && Boolean(proposal?.result?.team);
						const appliesFlow = scope !== "team" && Boolean(proposal?.result?.workflow);
						const applyBlocked = appliesTeam && effectiveTeamDirty || appliesFlow && effectiveFlowDirty;
						React.useEffect(() => {
							if (assistantState && assistantState.targetKey && assistantState.targetKey !== targetKey) setAssistantState((prev) => ({
								...prev ?? {},
								proposal: null,
								targetKey,
								startedAt: 0
							}));
							else if (!assistantState) setLocalProposal(null);
						}, [targetKey]);
						const id = proposal?.id ?? proposal?.runId;
						const cancelledIdsRef = React.useRef(/* @__PURE__ */ new Set());
						const isAssistantActive = Boolean(id && proposal && ACTIVE.includes(proposal.status) && !cancelledIdsRef.current.has(id));
						React.useEffect(() => {
							if (!isAssistantActive) return void 0;
							let cancelled = false;
							const pollOnce = async () => {
								if (cancelled || cancelledIdsRef.current.has(id)) return;
								setNowTick(Date.now());
								try {
									const fresh = await call("assistant_status", { id });
									if (!cancelled && !cancelledIdsRef.current.has(id) && targetRef.current === targetKey) setProposal(fresh);
								} catch {}
							};
							const kickTimer = setTimeout(pollOnce, 120);
							kickTimer.unref?.();
							const timer = setInterval(pollOnce, 1200);
							timer.unref?.();
							return () => {
								cancelled = true;
								clearTimeout(kickTimer);
								clearInterval(timer);
							};
						}, [
							isAssistantActive,
							id,
							targetKey
						]);
						const escalations = [];
						if (appliesTeam && teamRecord?.team && proposal?.result?.team) {
							const rank = {
								analysis: 0,
								"project-edit": 1,
								"trusted-exec": 2
							};
							const curMode = teamRecord.team.policy?.mode ?? "analysis";
							const propMode = proposal.result.team.policy?.mode ?? "analysis";
							if ((rank[propMode] ?? 0) > (rank[curMode] ?? 0)) escalations.push(`${t("policy")}: ${curMode} → ${propMode}`);
							const curTools = new Set([teamRecord.team.coordinator, ...teamRecord.team.roles ?? []].flatMap((r) => r?.tools ?? []));
							const propTools = new Set([proposal.result.team.coordinator, ...proposal.result.team.roles ?? []].flatMap((r) => r?.tools ?? []));
							const newHighTools = [
								"pwsh",
								"write",
								"edit"
							].filter((tool) => propTools.has(tool) && !curTools.has(tool));
							if (newHighTools.length > 0) escalations.push(`+ ${t("tools")}: ${newHighTools.join(", ")}`);
							const curCoordModel = `${teamRecord.team.coordinator?.provider}:${teamRecord.team.coordinator?.model}`;
							const propCoordModel = `${proposal.result.team.coordinator?.provider}:${proposal.result.team.coordinator?.model}`;
							if (curCoordModel !== propCoordModel) escalations.push(`${t("model")}: ${curCoordModel} → ${propCoordModel}`);
						}
						const changes = [];
						function diff(before, after, path) {
							if (changes.length >= 60 || JSON.stringify(before) === JSON.stringify(after)) return;
							if (before && after && typeof before === "object" && typeof after === "object" && Array.isArray(before) === Array.isArray(after)) for (const key of /* @__PURE__ */ new Set([...Object.keys(before), ...Object.keys(after)])) diff(before[key], after[key], `${path}.${key}`);
							else changes.push(`${path}\n− ${pretty(before) ?? t("empty")}\n+ ${pretty(after) ?? t("empty")}`);
						}
						if (appliesTeam) diff(teamRecord?.team, proposal.result.team, t("teams"));
						if (appliesFlow) diff(flowRecord?.workflow, proposal.result.workflow, t("workflows"));
						const confirmApply = async () => {
							if (typeof onConfirm === "function") return Boolean(await onConfirm({
								title: t("helperApply"),
								message: t("applyConfirm")
							}));
							if (typeof globalThis.window?.confirm === "function") return Boolean(globalThis.window.confirm(t("applyConfirm")));
							return false;
						};
						return h("aside", { className: "card helper stack" }, h("h2", null, t("helper")), h("p", { className: "small muted" }, t("helperIntro")), h("label", null, t("assistantScopeLabel"), h("select", {
							"data-assistant-scope": "true",
							value: scope,
							disabled: busy,
							onChange: (e) => setScope(e.target.value)
						}, h("option", { value: "both" }, t("assistantScopeBoth")), h("option", { value: "team" }, t("assistantScopeTeam")), h("option", { value: "workflow" }, t("assistantScopeWorkflow")))), effectiveTeamDirty && scope !== "workflow" && h("p", {
							className: "error small",
							"data-assistant-dirty-team": "true"
						}, t("assistantDirtyTeamWarn")), effectiveFlowDirty && scope !== "team" && h("p", {
							className: "error small",
							"data-assistant-dirty-workflow": "true"
						}, t("assistantDirtyWorkflowWarn")), area(t("helperPrompt"), prompt, setPrompt, { disabled: busy || startBlocked || !hasTarget }), button(t("helperStart"), () => work(async () => {
							if (scope !== "workflow" && teamDirtyRef.current || scope !== "team" && flowDirtyRef.current) throw new Error(t("saveBeforeHelper"));
							const key = targetKey;
							const started = await call("assistant_start", {
								prompt,
								scope,
								...scope !== "workflow" && teamRecord?.id ? {
									teamDraftId: teamRecord.id,
									expectedTeamRevision: teamRecord.revision
								} : {},
								...scope !== "team" && flowRecord?.id ? {
									workflowDraftId: flowRecord.id,
									expectedWorkflowRevision: flowRecord.revision
								} : {}
							});
							if (targetRef.current === key) {
								setProposal(started);
								setStartedAt(Date.now());
							}
						}), {
							disabled: busy || startBlocked || !prompt.trim() || !hasTarget,
							className: "primary"
						}), !hasTarget && h("p", { className: "small muted" }, t("chooseSaved")), proposal && h(React.Fragment, null, h("div", { className: "row between" }, h("h3", { style: { margin: 0 } }, `${t("proposed")}: ${status(proposal.status ?? "")}`), proposal.contextCompacted && h("span", {
							className: "badge badge-info",
							"data-assistant-compacted": "true"
						}, t("assistantCompactedNote"))), isAssistantActive && startedAt > 0 && nowTick - startedAt > 3e4 && h("p", { className: "small muted" }, t("assistantTimeoutHint")), h("div", { className: "row" }, id && button(t("helperStatus"), () => work(async () => setProposal(await call("assistant_status", { id }))), { disabled: busy }), isAssistantActive && button(t("assistantCancelBtn"), () => {
							cancelledIdsRef.current.add(id);
							setProposal((prev) => prev && (prev.id ?? prev.runId) === id ? {
								...prev,
								status: "cancelled"
							} : prev);
							return work(async () => {
								const stoppedRes = await call("stop_run", { id });
								setProposal((prev) => prev && (prev.id ?? prev.runId) === id ? {
									...prev,
									...stoppedRes ?? {},
									status: stoppedRes?.status || "cancelled"
								} : prev);
							});
						}, {
							disabled: busy,
							className: "danger",
							"data-assistant-cancel": id
						}), button(t("assistantDiscardBtn"), () => setProposal(null), {
							disabled: busy,
							"data-assistant-discard": "true"
						})), escalations.length > 0 && h("div", {
							className: "tsn-triage-card warn small",
							"data-assistant-escalation": "true"
						}, h("strong", null, t("assistantEscalationWarn")), ...escalations.map((line, i) => h("div", { key: i }, line))), proposal.result?.explanation && h("div", { className: "tsn-triage-card small" }, proposal.result.explanation), changes.length > 0 && h("details", { open: true }, h("summary", null, t("changes")), h("pre", null, bounded(changes.join("\n\n")))), h("details", null, h("summary", null, t("rawJsonLabel")), h("pre", null, bounded(proposal.diff ?? proposal.proposal ?? proposal.result ?? proposal))), proposal.error && h("pre", { className: "error" }, proposal.error), id && !ACTIVE.includes(proposal.status) && button(t("helperApply"), fireConfirm(async () => {
							if (!await confirmApply()) return;
							return work(async () => {
								const liveAppliesTeam = scope !== "workflow" && Boolean(proposal?.result?.team);
								const liveAppliesFlow = scope !== "team" && Boolean(proposal?.result?.workflow);
								if (liveAppliesTeam && teamDirtyRef.current) throw new Error(t("assistantDirtyTeamWarn"));
								if (liveAppliesFlow && flowDirtyRef.current) throw new Error(t("assistantDirtyWorkflowWarn"));
								const key = targetKey;
								const result = await call("assistant_apply", {
									id,
									scope
								});
								await reload();
								if (targetRef.current === key) {
									onApplied(result, {
										scope,
										appliesTeam: liveAppliesTeam && !teamDirtyRef.current,
										appliesFlow: liveAppliesFlow && !flowDirtyRef.current
									});
									setProposal((current) => current?.id === id ? {
										...current,
										status: "applied"
									} : current);
								}
							});
						}), { disabled: busy || applyBlocked || !appliesTeam && !appliesFlow || ![
							"ready",
							"completed",
							"succeeded",
							"proposed"
						].includes(proposal.status) })));
					}
					function App() {
						useLocale();
						const hasExternalBoard = useHasExternalBoard();
						const [boardTasks, setBoardTasks] = React.useState(() => getBoardService()?.snapshot?.()?.tasks ?? []);
						React.useEffect(() => {
							const svc = getBoardService();
							if (!svc) {
								setBoardTasks([]);
								return;
							}
							setBoardTasks(svc.snapshot?.()?.tasks ?? []);
							return svc.subscribe?.((next) => setBoardTasks(next?.tasks ?? svc.snapshot?.()?.tasks ?? []));
						}, [hasExternalBoard]);
						const [data, setData] = React.useState(null);
						const [tab, setTab] = React.useState(() => {
							try {
								const saved = window.localStorage.getItem("teamStudio.view");
								return [
									"board",
									"teams",
									"workflows"
								].includes(saved) ? saved : hasExternalBoard ? "teams" : "board";
							} catch {
								return hasExternalBoard ? "teams" : "board";
							}
						});
						const [helper, setHelper] = React.useState(false);
						const [busyAreas, setBusyAreas] = React.useState({});
						const busyAreasRef = React.useRef({});
						const busy = Boolean(busyAreas.app || busyAreas.teams || busyAreas.workflows || busyAreas.board || busyAreas.drawer || busyAreas.assistant);
						const [error, setError] = React.useState("");
						const [drawerError, setDrawerError] = React.useState("");
						const [notice, setNotice] = React.useState("");
						const [archiveMode, setArchiveMode] = React.useState(false);
						const archiveModeRef = React.useRef(false);
						const [teamRecord, setTeamRecord] = React.useState(null);
						const [teamDirty, setTeamDirty] = React.useState(false);
						const teamDirtyRef = React.useRef(false);
						teamDirtyRef.current = teamDirty;
						const [flowRecord, setFlowRecord] = React.useState(null);
						const [flowDirty, setFlowDirty] = React.useState(false);
						const flowDirtyRef = React.useRef(false);
						flowDirtyRef.current = flowDirty;
						const [itemRecord, setItemRecord] = React.useState(null);
						const [confirmState, setConfirmState] = React.useState(null);
						const [showArchivedTeams, setShowArchivedTeams] = React.useState(false);
						const [undoArchiveInfo, setUndoArchiveInfo] = React.useState(null);
						const [assistantState, setAssistantState] = React.useState({
							prompt: "",
							scope: "both",
							proposal: null,
							targetKey: "",
							startedAt: 0
						});
						const [staleConflict, setStaleConflict] = React.useState(false);
						React.useEffect(() => {
							activeConfirmHandler = (opts) => new Promise((resolve) => setConfirmState({
								...opts ?? {},
								resolve
							}));
							return () => {
								activeConfirmHandler = null;
							};
						}, []);
						const [run, setRun] = React.useState(null);
						const [storageIssue, setStorageIssue] = React.useState(null);
						const [runActions, setRunActions] = React.useState(null);
						const [selectedItemId, setSelectedItemId] = React.useState(null);
						const itemDraftBaseline = React.useRef(null);
						const returnFocus = React.useRef(null);
						const [artifacts, setArtifacts] = React.useState([]);
						const [messages, setMessages] = React.useState([]);
						const [executions, setExecutions] = React.useState([]);
						const [pendingCommands, setPendingCommands] = React.useState([]);
						const mounted = React.useRef(true);
						const selectedRunId = React.useRef(null);
						const openRunItemIdRef = React.useRef(null);
						const openItemLatestRunRef = React.useRef(null);
						const userPinnedHistoryRef = React.useRef(false);
						const runRequest = React.useRef(0);
						const catalogRequest = React.useRef(0);
						const appErrorRef = React.useRef(null);
						React.useEffect(() => {
							if (error && tab !== "teams") appErrorRef.current?.scrollIntoView?.({ block: "nearest" });
						}, [error, tab]);
						React.useEffect(() => {
							try {
								window.localStorage.setItem("teamStudio.view", tab);
							} catch {}
						}, [tab]);
						function applyFocusDraft(teamsList) {
							let targetId = "";
							try {
								targetId = window.localStorage.getItem("teamStudio.focusDraftId") || "";
							} catch {}
							if (!targetId) return false;
							const found = (teamsList ?? []).find((item) => item.id === targetId);
							if (!found) return false;
							if (teamDirtyRef.current && typeof globalThis.window?.confirm === "function" && !globalThis.window.confirm(t("discard"))) return false;
							try {
								window.localStorage.removeItem("teamStudio.focusDraftId");
							} catch {}
							setTeamRecord(clone(found));
							setTeamDirty(false);
							setTab("teams");
							setNotice(t("triageDraftFocusedNotice"));
							return true;
						}
						async function reload(opts = {}) {
							const request = ++catalogRequest.current;
							const value = await call("catalog", opts?.includeArchived ?? archiveModeRef.current ? { includeArchived: true } : {});
							if (value.readOnly || value.recoveryRequired) {
								if (mounted.current && request === catalogRequest.current) {
									setStorageIssue(value);
									setRun(null);
									setData(null);
								}
								return value;
							}
							const next = {
								...value,
								teams: value.teams ?? value.drafts ?? [],
								workflows: value.workflows ?? [],
								teamRevisions: value.teamRevisions ?? value.revisions ?? [],
								workflowRevisions: value.workflowRevisions ?? [],
								items: value.items ?? [],
								runs: value.runs ?? [],
								workspaces: value.workspaces ?? [],
								directoryPickerKind: value.directoryPickerKind ?? null,
								models: value.models ?? []
							};
							let focused = false;
							if (mounted.current && request === catalogRequest.current) {
								setStorageIssue(null);
								setData(next);
								if (!(next.archivedItemCount > 0) && archiveModeRef.current) {
									archiveModeRef.current = false;
									setArchiveMode(false);
								}
								focused = applyFocusDraft(next.teams);
								if (!focused) setTeamRecord((current) => {
									if (!current) return next.teams[0] ? clone(next.teams[0]) : {
										revision: 0,
										team: freshTeam(next)
									};
									if (!teamDirtyRef.current && current.id) {
										const updated = next.teams.find((t) => t.id === current.id);
										if (updated && updated.revision !== current.revision) return clone(updated);
									}
									return current;
								});
								const preferredWorkflow = next.workflows.find((w) => ![
									"builtin-coordination",
									"builtin-development",
									"builtin-self-test-flow"
								].includes(w.id)) ?? next.workflows[0];
								setFlowRecord((current) => {
									if (!current) return preferredWorkflow ? clone(preferredWorkflow) : {
										revision: 0,
										workflow: freshWorkflow()
									};
									if (!flowDirtyRef.current && current.id) {
										const updated = next.workflows.find((w) => w.id === current.id);
										if (updated && updated.revision !== current.revision) return clone(updated);
									}
									return current;
								});
								if (selectedRunId.current && !userPinnedHistoryRef.current && openRunItemIdRef.current) {
									const trackedIt = (next.items ?? []).find((it) => it.id === openRunItemIdRef.current);
									const nextLatest = trackedIt ? trackedIt.activeRunId ?? trackedIt.history?.at(-1) : null;
									if (nextLatest && nextLatest !== openItemLatestRunRef.current && nextLatest !== selectedRunId.current) {
										openItemLatestRunRef.current = nextLatest;
										openRun(nextLatest);
									}
								}
							}
							return {
								...next,
								focusedDraft: focused
							};
						}
						React.useEffect(() => {
							mounted.current = true;
							reload().then((value) => {
								if (!mounted.current || value.readOnly || value.recoveryRequired) return;
								if (!value.focusedDraft) setTeamRecord((current) => current ?? (value.teams[0] ? clone(value.teams[0]) : {
									revision: 0,
									team: freshTeam(value)
								}));
								const preferredWorkflow = value.workflows.find((w) => ![
									"builtin-coordination",
									"builtin-development",
									"builtin-self-test-flow"
								].includes(w.id)) ?? value.workflows[0];
								setFlowRecord((current) => current ?? (preferredWorkflow ? clone(preferredWorkflow) : {
									revision: 0,
									workflow: freshWorkflow()
								}));
							}).catch((reason) => {
								if (mounted.current) setError(reason.message);
							});
							const onFocusDraft = () => {
								setTab("teams");
								reload().catch(() => {});
							};
							const onOpenTab = (event) => {
								const nextTab = event?.detail?.tab;
								if ([
									"teams",
									"workflows",
									"board"
								].includes(nextTab)) setTab(nextTab);
							};
							window.addEventListener("team-studio:focus-draft", onFocusDraft);
							window.addEventListener("team-studio:open-tab", onOpenTab);
							return () => {
								mounted.current = false;
								window.removeEventListener("team-studio:focus-draft", onFocusDraft);
								window.removeEventListener("team-studio:open-tab", onOpenTab);
							};
						}, []);
						React.useEffect(() => {
							const onKeyDown = (event) => {
								if (confirmState || itemRecord || run) return;
								if ((event.ctrlKey || event.metaKey) && String(event.key ?? "").toLowerCase() === "s") {
									event.preventDefault();
									if (tab === "teams") document.querySelector(".team-save-bar button.primary")?.click?.();
									else if (tab === "workflows") document.querySelector(".tsn-page button.primary")?.click?.();
									return;
								}
								const activeTag = document.activeElement?.tagName?.toUpperCase?.() ?? "";
								if ([
									"INPUT",
									"TEXTAREA",
									"SELECT"
								].includes(activeTag) || document.activeElement?.isContentEditable) return;
								if (tab === "board" && event.key === "/") {
									event.preventDefault();
									document.querySelector("[data-board-search]")?.focus?.();
								} else if (tab === "board" && !event.ctrlKey && !event.metaKey && !event.altKey && String(event.key ?? "").toLowerCase() === "n") {
									event.preventDefault();
									if (!busy && data) openItemEditor({
										revision: 0,
										initialStatus: "backlog",
										item: freshItem(data)
									});
								}
							};
							window.addEventListener("keydown", onKeyDown);
							return () => window.removeEventListener("keydown", onKeyDown);
						}, [
							tab,
							busy,
							confirmState,
							itemRecord,
							run,
							data
						]);
						async function workArea(areaKey, fn, entityKind = "") {
							if (busyAreasRef.current[areaKey]) return;
							busyAreasRef.current = {
								...busyAreasRef.current,
								[areaKey]: true
							};
							setBusyAreas(busyAreasRef.current);
							setError("");
							setNotice("");
							setStaleConflict(false);
							try {
								const value = await fn();
								if (mounted.current && typeof value === "string") setNotice(value);
							} catch (reason) {
								if (mounted.current) {
									const kind = entityKind || (areaKey === "teams" ? "team" : areaKey === "workflows" ? "workflow" : "item");
									if (String(reason?.message ?? reason).includes("STALE_REVISION")) setStaleConflict(true);
									setError(humanError(reason, kind));
								}
							} finally {
								if (mounted.current) {
									busyAreasRef.current = {
										...busyAreasRef.current,
										[areaKey]: false
									};
									setBusyAreas(busyAreasRef.current);
								}
							}
						}
						const work = (fn, entityKind = "") => workArea(tab === "teams" ? "teams" : tab === "workflows" ? "workflows" : tab === "board" ? "board" : "app", fn, entityKind);
						async function workDrawer(fn) {
							if (busyAreasRef.current.drawer) return;
							busyAreasRef.current = {
								...busyAreasRef.current,
								drawer: true
							};
							setBusyAreas(busyAreasRef.current);
							setDrawerError("");
							setNotice("");
							setStaleConflict(false);
							try {
								const value = await fn();
								if (mounted.current && typeof value === "string") setNotice(value);
							} catch (reason) {
								if (mounted.current) {
									if (String(reason?.message ?? reason).includes("STALE_REVISION")) setStaleConflict(true);
									setDrawerError(humanError(reason, run ? "run" : "item"));
								}
							} finally {
								if (mounted.current) {
									busyAreasRef.current = {
										...busyAreasRef.current,
										drawer: false
									};
									setBusyAreas(busyAreasRef.current);
								}
							}
						}
						async function fetchRun(id, { explicit = false } = {}) {
							if (!id) return;
							if (explicit) {
								selectedRunId.current = id;
								setDrawerError("");
							} else if (selectedRunId.current !== id) return;
							const request = ++runRequest.current;
							const value = await call("run_status", { id });
							if (!mounted.current || request !== runRequest.current || selectedRunId.current !== id) return;
							if (value.readOnly || value.recoveryRequired) {
								setStorageIssue(value);
								setRun(null);
								setArtifacts([]);
								setMessages([]);
								setExecutions([]);
								return;
							}
							const current = value.run ?? value;
							const availableArtifacts = value.artifacts ?? await call("artifacts", { runId: id });
							if (!mounted.current || request !== runRequest.current || selectedRunId.current !== id) return;
							if (explicit && current?.itemId) {
								openRunItemIdRef.current = current.itemId;
								if (!userPinnedHistoryRef.current) openItemLatestRunRef.current = current.id;
							}
							setStorageIssue(null);
							setRun(current);
							setRunActions(value.actions ?? null);
							setExecutions(value.executions ?? []);
							setPendingCommands(value.pendingCommands ?? []);
							setMessages(value.messages ?? current.messages ?? (current.events ?? []).filter((event) => event.type === "message").map((event) => event.detail ?? event));
							setArtifacts(Array.isArray(availableArtifacts) ? availableArtifacts : availableArtifacts.artifacts ?? []);
						}
						const openRun = (id) => fetchRun(id, { explicit: true });
						const refreshSelectedRun = () => {
							const id = selectedRunId.current;
							return id ? fetchRun(id, { explicit: false }) : Promise.resolve();
						};
						const sseState = useStudioChanges(async () => {
							await reload();
							await refreshSelectedRun();
						});
						const loadTeam = (record) => {
							if (teamDirty && !window.confirm(t("discard"))) return;
							setError("");
							setNotice("");
							setTeamRecord(clone(record));
							setTeamDirty(false);
						};
						const loadFlow = (record) => {
							if (flowDirty && !window.confirm(t("discard"))) return;
							setError("");
							setNotice("");
							setFlowRecord(clone(record));
							setFlowDirty(false);
						};
						function library(kind) {
							const isTeam = kind === "team";
							const areaKey = isTeam ? "teams" : "workflows";
							const libBusy = Boolean(busyAreas[areaKey]);
							const rawValues = isTeam ? data.teams : data.workflows;
							const current = isTeam ? teamRecord : flowRecord;
							const allValues = isTeam ? rawValues : [...rawValues].filter((r) => r?.id !== "builtin-self-test-flow").sort((a, b) => {
								const aLegacy = ["builtin-coordination", "builtin-development"].includes(a?.id) ? 1 : 0;
								const bLegacy = ["builtin-coordination", "builtin-development"].includes(b?.id) ? 1 : 0;
								if (aLegacy !== bLegacy) return aLegacy - bLegacy;
								const ap = presetIdForDraftId(a?.id);
								const bp = presetIdForDraftId(b?.id);
								return (ap ? PRESET_ORDER.indexOf(ap) : -1) - (bp ? PRESET_ORDER.indexOf(bp) : -1);
							});
							const revList = isTeam ? data.teamRevisions ?? [] : data.workflowRevisions ?? [];
							const isAllRevsArchived = (rec) => {
								const revs = revList.filter((r) => r.draftId === rec.id);
								return revs.length > 0 && revs.every((r) => Boolean(r.archived));
							};
							const archivedTeamCount = isTeam ? allValues.filter(isAllRevsArchived).length : 0;
							const values = isTeam && !showArchivedTeams ? allValues.filter((rec) => !isAllRevsArchived(rec) || rec.id === current?.id) : allValues;
							const isBuiltinDef = (id) => !id || id.startsWith("builtin-") || id.startsWith("helper-") || !isTeam && ([
								"builtin-coordination",
								"builtin-development",
								"builtin-self-test-flow"
							].includes(id) || Boolean(presetIdForDraftId(id)));
							return h("aside", { className: "card stack" }, h("div", { className: "row between" }, h("h2", { style: { margin: 0 } }, t(isTeam ? "teams" : "pipelinesTab")), h("div", {
								className: "row",
								style: { gap: "6px" }
							}, button(`+ ${t("new")}`, () => isTeam ? loadTeam({
								revision: 0,
								team: freshTeam(data)
							}) : loadFlow({
								revision: 0,
								workflow: freshWorkflow()
							}), { disabled: libBusy }), isTeam && (data?.agentPresets ?? []).some((p) => String(p?.id ?? "").startsWith("gt-1c-")) && button(t("new1cTeamBtn"), () => loadTeam({
								revision: 0,
								team: build1cTeamTemplate(data, { isRu: t("lead") === "Координатор" })
							}), {
								disabled: libBusy,
								className: "tsn-pill-btn",
								"data-new-1c-team": "true"
							}))), archivedTeamCount > 0 && h("label", {
								className: "check small",
								style: { margin: 0 }
							}, h("input", {
								type: "checkbox",
								"data-show-archived-teams": "true",
								checked: showArchivedTeams,
								onChange: (e) => setShowArchivedTeams(e.target.checked)
							}), `${t("showArchivedTeams")} (${archivedTeamCount})`), ...values.map((record) => {
								const latestPub = revList.filter((rev) => rev.draftId === record.id && !rev.archived).sort((a, b) => Number(b.revision ?? 0) - Number(a.revision ?? 0))[0] ?? revList.filter((rev) => rev.draftId === record.id).sort((a, b) => Number(b.revision ?? 0) - Number(a.revision ?? 0))[0];
								const isRuLocale = t("lead") === "Координатор";
								const name = isTeam ? record.team?.name || t("unnamedTeam") : localizedPipelineName(record, isRuLocale) || t("unnamedTeam");
								const builtin = isBuiltinDef(record.id);
								return h("div", {
									key: record.id,
									className: "tsn-library-row"
								}, h("button", {
									type: "button",
									disabled: libBusy,
									className: `list-button${current?.id === record.id ? " selected" : ""}`,
									"aria-pressed": current?.id === record.id,
									onClick: () => isTeam ? loadTeam(record) : loadFlow(record)
								}, h("span", { style: {
									overflow: "hidden",
									textOverflow: "ellipsis"
								} }, name), h("span", { className: latestPub ? latestPub.archived ? "badge" : "badge badge-ok" : "badge" }, latestPub ? latestPub.archived ? t("archiveTeamLabel") : `✓ v${latestPub.revision}` : `r${record.revision}`)), button("⧉", () => workArea(areaKey, async () => {
									const cloned = await call(isTeam ? "clone_team" : "clone_workflow", { id: record.id });
									await reload();
									if (isTeam) {
										setTeamRecord(clone(cloned));
										setTeamDirty(false);
									} else {
										setFlowRecord(clone(cloned));
										setFlowDirty(false);
									}
									return t("saved");
								}, isTeam ? "team" : "workflow"), {
									disabled: libBusy,
									className: "tsn-library-icon-btn",
									title: t("cloneBtn"),
									"aria-label": `${t("cloneBtn")}: ${name}`,
									...isTeam ? current?.id === record.id ? { "data-clone-team": record.id } : { "data-clone-team-row": record.id } : current?.id === record.id ? { "data-clone-workflow": record.id } : { "data-clone-workflow-row": record.id }
								}), !builtin && button("🗑", fireConfirm(async () => {
									if (!await confirmAction({
										title: t("deleteBtn"),
										message: isTeam ? t("deleteTeamConfirm") : t("deleteWorkflowConfirm"),
										danger: true
									})) return;
									return workArea(areaKey, async () => {
										await call(isTeam ? "delete_team" : "delete_workflow", {
											id: record.id,
											expectedRevision: record.revision
										});
										const freshCat = await reload();
										const remaining = (isTeam ? freshCat?.teams : freshCat?.workflows) ?? [];
										if (current?.id === record.id) if (isTeam) {
											setTeamRecord(remaining[0] ? clone(remaining[0]) : {
												revision: 0,
												team: freshTeam(freshCat)
											});
											setTeamDirty(false);
										} else {
											setFlowRecord(remaining[0] ? clone(remaining[0]) : {
												revision: 0,
												workflow: freshWorkflow()
											});
											setFlowDirty(false);
										}
										return t("deletedNotice");
									}, isTeam ? "team" : "workflow");
								}), {
									disabled: libBusy,
									className: "danger tsn-library-icon-btn",
									title: t("deleteBtn"),
									"aria-label": `${t("deleteBtn")}: ${name}`,
									...isTeam ? current?.id === record.id ? { "data-delete-team": record.id } : { "data-delete-team-row": record.id } : current?.id === record.id ? { "data-delete-workflow": record.id } : { "data-delete-workflow-row": record.id }
								}));
							}));
						}
						function backToCard() {
							const target = [...document.querySelectorAll("[data-task-inspect]")].find((element) => element.dataset.taskInspect === selectedItemId) ?? (returnFocus.current?.isConnected ? returnFocus.current : null);
							if (target) {
								target.focus();
								target.scrollIntoView?.({
									block: "nearest",
									inline: "nearest",
									behavior: "smooth"
								});
							}
						}
						function openItemEditor(record) {
							setDrawerError("");
							returnFocus.current = document.activeElement;
							itemDraftBaseline.current = JSON.stringify(record.item);
							setItemRecord(record);
						}
						function closeItemEditor() {
							if (itemRecord && JSON.stringify(itemRecord.item) !== itemDraftBaseline.current && !window.confirm(t("discard"))) return false;
							setDrawerError("");
							setItemRecord(null);
							return true;
						}
						function closeRunDetails() {
							selectedRunId.current = null;
							openRunItemIdRef.current = null;
							openItemLatestRunRef.current = null;
							userPinnedHistoryRef.current = false;
							runRequest.current++;
							setDrawerError("");
							setRun(null);
						}
						if (storageIssue) return h("div", { className: "tsn tsn-page" }, h("style", null, CSS), h(StorageUnavailable, {
							value: storageIssue,
							onRefresh: () => work(reload)
						}));
						if (!data || !teamRecord || !flowRecord) return h("div", {
							className: "tsn tsn-page",
							"data-build": buildId
						}, h("style", null, CSS), h("h1", null, t("title")), error ? h("p", {
							className: "error",
							role: "alert"
						}, error) : t("loading"), button(t("refresh"), () => work(async () => {
							const value = await reload();
							setTeamRecord(value.teams[0] ?? {
								revision: 0,
								team: freshTeam(value)
							});
							setFlowRecord(value.workflows[0] ?? {
								revision: 0,
								workflow: freshWorkflow()
							});
						})));
						const activeDraftCtx = teamRecord?.id ? readDraftContext(teamRecord.id) : null;
						const latestPubForRecord = teamRecord?.id ? (data.teamRevisions ?? []).filter((r) => r.draftId === teamRecord.id).sort((a, b) => Number(b.revision ?? 0) - Number(a.revision ?? 0))[0] ?? null : null;
						const matchedStudioItem = teamRecord?.id && !hasExternalBoard ? (data.items ?? []).find((it) => activeDraftCtx?.itemId && it.id === activeDraftCtx.itemId || it.pendingTeamDraftId === teamRecord.id) ?? null : null;
						const matchedBoardCard = teamRecord?.id && hasExternalBoard ? boardTasks.find((c) => activeDraftCtx?.cardId && c.id === activeDraftCtx.cardId || c.integrations?.["team-studio"]?.pendingTeamDraftId === teamRecord.id) ?? null : null;
						const boundTeamRevisionId = hasExternalBoard ? matchedBoardCard?.integrations?.["team-studio"]?.teamRevisionId && latestPubForRecord && matchedBoardCard.integrations["team-studio"].teamRevisionId === latestPubForRecord.id ? matchedBoardCard.integrations["team-studio"].teamRevisionId : "" : matchedStudioItem?.teamRevisionId && latestPubForRecord && matchedStudioItem.teamRevisionId === latestPubForRecord.id ? matchedStudioItem.teamRevisionId : !matchedStudioItem && activeDraftCtx && latestPubForRecord ? latestPubForRecord.id : "";
						const linkedTask = teamRecord?.id && (matchedStudioItem || matchedBoardCard || activeDraftCtx) ? {
							title: matchedBoardCard?.title ?? matchedStudioItem?.title ?? activeDraftCtx?.title ?? "",
							description: matchedBoardCard?.description ?? matchedStudioItem?.description ?? activeDraftCtx?.description ?? "",
							criteria: matchedBoardCard?.integrations?.["team-studio"]?.criteria ?? matchedStudioItem?.criteria ?? activeDraftCtx?.criteria ?? "",
							boundTeamRevisionId,
							onOpenBoard: () => hasExternalBoard ? openBoardPanel() : setTab("board"),
							onReturnToChat: () => {
								const targetSid = matchedStudioItem?.originSessionId || activeDraftCtx?.sessionId || "";
								if (targetSid) openSession(targetSid);
								else try {
									getLayout()?.selectPanel?.(null);
								} catch {}
							},
							onStartTask: !hasExternalBoard && matchedStudioItem && !matchedStudioItem.activeRunId && matchedStudioItem.teamRevisionId && !["running", "done"].includes(matchedStudioItem.status) ? () => work(async () => {
								const started = await call("start_item", {
									id: matchedStudioItem.id,
									expectedRevision: matchedStudioItem.revision,
									idempotencyKey: identifier("linked-start")
								});
								const dockSid = matchedStudioItem.originSessionId || activeDraftCtx?.sessionId || "";
								if (dockSid) clearDockDraft(dockSid);
								clearDraftContext(teamRecord.id);
								await reload();
								setSelectedItemId(matchedStudioItem.id);
								setTab("board");
								await openRun((started.run ?? started).id);
								return t("dockCreated");
							}) : hasExternalBoard && matchedBoardCard && boundTeamRevisionId && !matchedBoardCard.integrations?.["team-studio"]?.run?.active && matchedBoardCard.status !== "done" ? () => work(async () => {
								await getBoardService()?.dispatch?.({
									extensionId: "team-studio",
									action: "start",
									taskId: matchedBoardCard.id,
									payload: {}
								});
								if (activeDraftCtx?.sessionId) clearDockDraft(activeDraftCtx.sessionId);
								clearDraftContext(teamRecord.id);
								openBoardPanel();
							}) : null
						} : null;
						let content;
						if (tab === "teams") content = h("div", { className: "grid" }, library("team"), h(TeamEditor, {
							data,
							record: teamRecord,
							setRecord: setTeamRecord,
							dirty: teamDirty,
							setDirty: setTeamDirty,
							busy: Boolean(busyAreas.teams),
							work: (fn) => workArea("teams", fn, "team"),
							reload,
							error,
							linkedTask,
							onOpenPipelines: () => {
								setError("");
								setNotice("");
								setTab("workflows");
							},
							onPublished: async (pub) => {
								if (!hasExternalBoard || !matchedBoardCard || !pub?.id) return;
								if ((matchedBoardCard.integrations?.["team-studio"] ?? {}).teamRevisionId === pub.id) return;
								try {
									await getBoardService()?.dispatch?.({
										extensionId: "team-studio",
										action: "configure",
										taskId: matchedBoardCard.id,
										payload: {
											teamRevisionId: pub.id,
											requireTriage: false
										}
									});
								} catch {}
							}
						}));
						if (tab === "workflows") content = h("div", { className: "grid" }, library("workflow"), h(PipelineEditor, {
							key: flowRecord.id ?? "new-workflow",
							data,
							record: flowRecord,
							setRecord: setFlowRecord,
							dirty: flowDirty,
							setDirty: setFlowDirty,
							busy: Boolean(busyAreas.workflows),
							work: (fn) => workArea("workflows", fn, "workflow"),
							reload,
							onError: setError,
							renderRawDag: () => h(FlowEditor, {
								key: flowRecord.id ?? "new-workflow",
								data,
								record: flowRecord,
								setRecord: setFlowRecord,
								dirty: flowDirty,
								setDirty: setFlowDirty,
								busy: Boolean(busyAreas.workflows),
								work: (fn) => workArea("workflows", fn, "workflow"),
								reload,
								onError: setError
							}),
							renderLifecycle: () => h(DefinitionLifecycle, {
								data,
								record: flowRecord,
								kind: "workflow"
							})
						}));
						if (tab === "board") {
							const rawStudioItems = (data.items ?? []).filter((it) => !it.externalTaskId);
							const archivedList = (data.archivedItems ?? []).filter((it) => !it.externalTaskId);
							const seenItemIds = new Set(rawStudioItems.map((it) => it.id));
							const studioItems = [...rawStudioItems, ...archivedList.filter((it) => !seenItemIds.has(it.id))];
							const externalItemIds = new Set((data.items ?? []).filter((it) => it.externalTaskId).map((it) => it.id));
							const studioRuns = (data.runs ?? []).filter((r) => !externalItemIds.has(r.itemId) && !r.snapshot?.item?.externalTaskId);
							const archivedIds = new Set(studioItems.filter((it) => it.archivedAt).map((it) => it.id));
							const effectiveArchive = archiveMode && archivedIds.size > 0;
							const visibleRuns = studioRuns.filter((r) => effectiveArchive ? archivedIds.has(r.itemId) : !archivedIds.has(r.itemId)).slice(0, 30);
							const boardBusy = Boolean(busyAreas.board);
							const drawerBusy = Boolean(busyAreas.drawer);
							content = h("div", { className: "stack" }, h("div", { className: "row between" }, h("p", { className: "muted" }, t("boardHelp")), button(t("createItem"), () => openItemEditor({
								revision: 0,
								initialStatus: "backlog",
								item: freshItem(data)
							}), { disabled: boardBusy })), h(DetailDrawer, {
								open: !!itemRecord,
								title: itemRecord?.id ? itemRecord.item?.title || t("task") : t("createItem"),
								onClose: closeItemEditor,
								returnFocus: backToCard
							}, itemRecord && h(ItemEditor, {
								key: itemRecord.id ?? "new-item",
								data,
								record: itemRecord,
								setRecord: setItemRecord,
								busy: drawerBusy,
								work: workDrawer,
								reload,
								error: drawerError,
								embeddedInDrawer: true,
								onClose: closeItemEditor,
								onItemPersisted: (saved) => {
									itemDraftBaseline.current = JSON.stringify(cleanItem(saved));
								},
								onSaved: () => {
									setDrawerError("");
									setItemRecord(null);
								},
								onStarted: async (startedRun) => {
									setDrawerError("");
									setItemRecord(null);
									if (startedRun?.id) await openRun(startedRun.id);
								},
								onOpenDraft: (draft) => {
									if (teamDirty && typeof globalThis.window?.confirm === "function" && !globalThis.window.confirm(t("discard"))) return;
									if (draft?.team) {
										setTeamRecord(clone(draft));
										setTeamDirty(false);
									}
									setDrawerError("");
									setItemRecord(null);
									setTab("teams");
								}
							})), h(TaskBoard, {
								items: studioItems,
								runs: studioRuns,
								teamRevisions: data.teamRevisions,
								workflowRevisions: data.workflowRevisions,
								actionsByItem: data.itemActions,
								pendingCommandRunIds: data.pendingCommandRunIds ?? [],
								waitingChatByItem: data.waitingChatByItem ?? {},
								activeChatByItem: data.activeChatByItem ?? {},
								busy: boardBusy,
								selectedItemId,
								boardLayouts: data.boardLayouts ?? {},
								boardSettings: data.boardSettings ?? {},
								archivedCount: data.archivedItemCount,
								undoArchiveInfo,
								onConfirm: confirmAction,
								onArchiveChange: (nextArch) => {
									const nextBool = Boolean(nextArch);
									archiveModeRef.current = nextBool;
									setArchiveMode(nextBool);
									if (nextBool) reload({ includeArchived: true }).catch(() => {});
								},
								onSaveLayout: async ({ scope, layout, expectedRevision }) => {
									await call("save_board_layout", {
										scope,
										layout,
										...expectedRevision !== void 0 ? { expectedRevision } : {}
									});
									await reload();
								},
								onSaveSettings: async (settings) => {
									await call("save_board_settings", { settings });
									await reload();
								},
								onQuickAdd: async ({ title }) => {
									const defaultCwd = data?.workspaces?.[0]?.path || data?.items?.[0]?.cwd || "/";
									await call("save_item", {
										expectedRevision: 0,
										item: {
											title: String(title ?? "").trim().slice(0, 160),
											description: String(title ?? "").trim(),
											criteria: t("lead") === "Координатор" ? "По описанию задачи." : "Per task description.",
											cwd: defaultCwd,
											teamRevisionId: null,
											context: {
												text: "",
												files: []
											},
											priority: 5
										}
									});
									await reload();
								},
								onBulkArchiveDone: () => workArea("board", async () => {
									const res = await preserveActivePanelDuring(() => call("archive_done_items", {}));
									const list = Array.isArray(res?.items) ? res.items : Array.isArray(res?.archived) ? res.archived : [];
									if (list.length > 0) setUndoArchiveInfo({
										ids: list.map((it) => ({
											id: it.id,
											expectedRevision: it.revision
										})),
										label: String(list.length)
									});
									if (run && list.some((it) => it.id === run.itemId)) closeRunDetails();
									await reload();
									return t("archivedNotice");
								}, "item"),
								onClearArchive: () => workArea("board", async () => {
									await call("clear_archive", {});
									setUndoArchiveInfo(null);
									if (run && archivedIds.has(run.itemId)) closeRunDetails();
									await reload();
									return t("deletedNotice");
								}, "item"),
								onCancelItem: (item) => workArea("board", async () => {
									await call("cancel_item", {
										id: item.id,
										expectedRevision: item.revision
									});
									await reload();
									if (selectedRunId.current) await refreshSelectedRun();
									return t("status_cancelled");
								}, "item"),
								onUndoArchive: () => workArea("board", async () => {
									const info = undoArchiveInfo;
									if (!info?.ids?.length) return;
									for (const entry of info.ids) await call("restore_item", {
										id: entry.id,
										expectedRevision: entry.expectedRevision
									});
									setUndoArchiveInfo(null);
									await reload();
									return t("restoredNotice");
								}, "item"),
								onArchiveItem: (item) => workArea("board", async () => {
									const archived = await preserveActivePanelDuring(() => call("archive_item", {
										id: item.id,
										expectedRevision: item.revision
									}));
									setUndoArchiveInfo({
										ids: [{
											id: item.id,
											expectedRevision: archived?.revision ?? item.revision + 1
										}],
										label: item.title
									});
									if (run?.itemId === item.id) closeRunDetails();
									await reload();
									return t("archivedNotice");
								}, "item"),
								onDeleteItem: (item) => workArea("board", async () => {
									await preserveActivePanelDuring(() => call("delete_item", {
										id: item.id,
										expectedRevision: item.revision
									}));
									if (run?.itemId === item.id) closeRunDetails();
									await reload();
									return t("deletedNotice");
								}, "item"),
								onRestoreArchive: (item) => workArea("board", async () => {
									await call("restore_item", {
										id: item.id,
										expectedRevision: item.revision
									});
									setUndoArchiveInfo(null);
									await reload();
									return t("restoredNotice");
								}, "item"),
								onMove: async (payload) => {
									setError("");
									let failure;
									try {
										await call("move_item", payload);
									} catch (error) {
										failure = error;
									}
									try {
										await reload();
									} catch (error) {
										failure ??= error;
									}
									if (failure) throw new Error(humanError(failure, "move"));
								},
								onEdit: (item) => {
									setSelectedItemId(item.id);
									openItemEditor({
										id: item.id,
										revision: item.revision,
										initialStatus: item.status,
										item: cleanItem(item)
									});
								},
								onClone: (item) => {
									setSelectedItemId(item.id);
									openItemEditor({
										revision: 0,
										initialStatus: "backlog",
										sourceTitle: item.title,
										item: prefillItemFrom(item, data)
									});
								},
								onStart: (item) => workArea("board", async () => {
									returnFocus.current = document.activeElement;
									setSelectedItemId(item.id);
									const started = await call("start_item", {
										id: item.id,
										expectedRevision: item.revision,
										idempotencyKey: identifier("start")
									});
									await reload();
									await openRun((started.run ?? started).id);
								}, "item"),
								onContinue: (item, opts = {}) => workArea("board", async () => {
									returnFocus.current = document.activeElement;
									setSelectedItemId(item.id);
									const continued = await call("continue_item", {
										id: item.id,
										expectedRevision: item.revision,
										adoptChatTurn: opts?.adoptChatTurn === true,
										idempotencyKey: identifier("continue")
									});
									await reload();
									const nextRunId = (continued?.run ?? continued)?.id;
									if (nextRunId) await openRun(nextRunId);
								}, "item"),
								onInspect: (item, targetRun) => {
									returnFocus.current = document.activeElement;
									setSelectedItemId(item.id);
									userPinnedHistoryRef.current = false;
									return workArea("board", () => openRun(targetRun?.id ?? item.activeRunId ?? item.history.at(-1)), "run");
								},
								onAccept: (item) => workArea("board", async () => {
									const accepted = await preserveActivePanelDuring(() => call("accept_item", {
										id: item.id,
										expectedRevision: item.revision,
										runId: item.history.at(-1)
									}));
									await reload();
									if (selectedRunId.current) await refreshSelectedRun();
									if (accepted?.worktreeState?.cleanupResult && !accepted.worktreeState.cleanupResult.ok) return t("cleanupFailedNotice");
									return t("acceptedNotice");
								}, "item"),
								onUpgradeTeam: (item, latestRev) => workArea("board", async () => {
									await call("save_item", {
										id: item.id,
										expectedRevision: item.revision,
										item: cleanItem({
											...item,
											teamRevisionId: latestRev.id
										})
									});
									await reload();
									return t("saved");
								}, "item"),
								onOpenSession: openSession
							}), h(DetailDrawer, {
								open: !!run,
								title: run?.snapshot?.item?.title ?? t("run"),
								onClose: closeRunDetails,
								returnFocus: backToCard
							}, run && h(React.Fragment, null, drawerError && h("p", {
								className: "error",
								role: "alert"
							}, drawerError), h(RunViewer, {
								key: run.id,
								record: run,
								artifacts,
								messages,
								executions,
								pendingCommands,
								actions: runActions,
								busy: drawerBusy,
								work: workDrawer,
								embeddedInDrawer: true,
								onConfirm: confirmAction,
								itemRuns: studioRuns.filter((r) => r.itemId === run.itemId).sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0)),
								onSelectRun: (rid) => {
									const curIt = studioItems.find((it) => it.id === run.itemId);
									const latestForIt = curIt ? curIt.activeRunId ?? curIt.history?.at(-1) : null;
									userPinnedHistoryRef.current = Boolean(latestForIt && rid !== latestForIt);
									return workDrawer(() => openRun(rid));
								},
								onCancelItem: async (it) => {
									await call("cancel_item", {
										id: it.id,
										expectedRevision: it.revision
									});
									await reload();
									await refreshSelectedRun();
									return t("status_cancelled");
								},
								refresh: async () => {
									await refreshSelectedRun();
									await reload();
								},
								onClose: closeRunDetails,
								onOpenSession: openSession,
								onCloneItem: () => {
									const src = studioItems.find((it) => it.id === run.itemId) ?? run.snapshot?.item;
									if (!src) return;
									closeRunDetails();
									openItemEditor({
										revision: 0,
										initialStatus: "backlog",
										sourceTitle: src.title,
										item: prefillItemFrom(src, data)
									});
								},
								onMoveItem: async (nextStatus) => {
									const curItem = studioItems.find((it) => it.id === run.itemId);
									if (!curItem) return;
									const moved = await call("move_item", {
										id: curItem.id,
										expectedRevision: curItem.revision,
										status: nextStatus
									});
									await reload();
									if (nextStatus === "backlog") {
										setNotice(t("returnedToBacklogNotice"));
										closeRunDetails();
										return;
									}
									const movedRunId = moved?.triggeredRunId ?? moved?.activeRunId;
									if (movedRunId) await openRun(movedRunId);
									else await refreshSelectedRun();
								},
								onStopAndBacklog: async () => {
									await callRunControl(call, "stop_run", run);
									let freshCat = await reload();
									let freshIt = (freshCat?.items ?? []).find((it) => it.id === run.itemId);
									if (freshIt && !freshIt.activeRunId && freshIt.status !== "backlog") {
										await call("move_item", {
											id: freshIt.id,
											expectedRevision: freshIt.revision,
											status: "backlog"
										});
										freshCat = await reload();
										freshIt = (freshCat?.items ?? []).find((it) => it.id === run.itemId);
									}
									if (!freshIt || freshIt.activeRunId || freshIt.status !== "backlog") throw new Error(t("action_RUN_NOT_STOPPABLE"));
									setNotice(t("returnedToBacklogNotice"));
									closeRunDetails();
								},
								item: studioItems.find((it) => it.id === run.itemId) ?? null,
								itemActions: data.itemActions?.[run.itemId] ?? null,
								waitingChat: data.waitingChatByItem?.[run.itemId] ?? null,
								onRunUpdated: async (nextRun) => {
									await reload();
									const nextId = nextRun?.run?.id ?? nextRun?.id;
									if (nextId) await openRun(nextId);
									else await refreshSelectedRun();
								},
								...buildFixRouteProps(run, data, reload, openRun)
							}))), visibleRuns.length > 0 && h("section", { className: "card" }, h("h3", null, t("run")), ...visibleRuns.map((record) => button(`${record.snapshot?.item?.title ?? record.id} · ${status(record.status)}`, () => workArea("board", () => openRun(record.id), "run"), {
								key: record.id,
								disabled: boardBusy,
								className: "list-button"
							}))));
						}
						const visibleTabs = [
							"teams",
							"workflows",
							"board"
						];
						const sseBadgeCls = sseState.status === "error" || sseState.lastError ? "badge badge-danger" : sseState.status === "connected" ? "badge badge-ok" : sseState.status === "polling" ? "badge badge-info" : "badge badge-warn";
						const sseTimeLabel = sseState.lastSyncedAt ? ` · ${new Date(sseState.lastSyncedAt).toLocaleTimeString()}` : "";
						const sseBadgeLabel = sseState.status === "error" || sseState.lastError ? t("sseError") : sseState.status === "connected" ? `${t("sseLive")}${sseTimeLabel}` : sseState.status === "polling" ? `${t("ssePolling")}${sseTimeLabel}` : t(sseState.status === "connecting" ? "sseConnecting" : "sseReconnecting");
						return h("div", {
							className: "tsn tsn-page",
							"data-build": buildId
						}, h("style", null, CSS), h("div", { className: "tsn-wrap stack" }, h("header", { className: "card row between" }, h("div", null, h("div", { className: "row" }, h("h1", null, t("title")), h("span", { className: "badge badge-info" }, data?.version || "0.2.6"), h("span", {
							className: sseBadgeCls,
							"data-sse-status": sseState.status,
							"data-last-synced": sseState.lastSyncedAt ?? "",
							title: sseState.lastError || ""
						}, sseBadgeLabel)), h("p", {
							className: "small muted",
							style: { margin: "2px 0 0" }
						}, t("localOnly"))), h("div", { className: "row" }, h("nav", {
							className: "tabs",
							"aria-label": t("title")
						}, ...visibleTabs.map((value) => button(value === "workflows" ? t("pipelinesTab") : t(value), () => {
							setError("");
							setNotice("");
							setStaleConflict(false);
							setTab(value);
						}, {
							key: value,
							className: tab === value ? "selected" : "",
							"aria-pressed": tab === value
						}))), hasExternalBoard && button(t("openTaskBoard"), openBoardPanel, {
							key: "task-board-link",
							className: "primary"
						}), button(t("helper"), () => setHelper(!helper), { "aria-pressed": helper }), button(t("refresh"), () => workArea("app", async () => {
							await reload();
							await refreshSelectedRun();
							sseState.markSynced?.();
						}), { disabled: Boolean(busyAreas.app) }))), tab !== "teams" && error && h("div", {
							ref: appErrorRef,
							role: "alert",
							className: "card error row between"
						}, h("span", null, error), staleConflict && button(t("staleConflictRefreshBtn"), () => workArea("app", async () => {
							await reload();
							await refreshSelectedRun();
						}), { className: "tsn-pill-btn" })), notice && h("div", {
							role: "status",
							className: "success"
						}, notice), h("div", { className: helper ? "workspace" : "" }, content, helper && h(Assistant, {
							teamRecord,
							flowRecord,
							busy: Boolean(busyAreas.assistant),
							work: (fn) => workArea("assistant", fn, "assistant"),
							reload,
							onConfirm: confirmAction,
							assistantState,
							setAssistantState,
							teamDirty,
							flowDirty,
							onApplied: (result, meta = {}) => {
								const nextTeam = result.teamDraft ?? result.team;
								const nextFlow = result.workflowDraft ?? result.workflow;
								if (nextTeam?.team && meta.appliesTeam !== false && !teamDirtyRef.current) {
									setTeamRecord(nextTeam);
									setTeamDirty(false);
								}
								if (nextFlow?.workflow && meta.appliesFlow !== false && !flowDirtyRef.current) {
									setFlowRecord(nextFlow);
									setFlowDirty(false);
								}
								setNotice(t("saved"));
							}
						}))), h(ConfirmDialog, {
							state: confirmState,
							onResolve: setConfirmState
						}));
					}
					function Dock(props) {
						useLocale();
						const hasExternalBoard = useHasExternalBoard();
						const sessionId = props.sessionId;
						const initialDraftState = (sid) => {
							const saved = readDockDraft(sid);
							return {
								open: Boolean(saved?.open),
								teamRevisionId: typeof saved?.teamRevisionId === "string" ? saved.teamRevisionId : "",
								workflowRevisionId: typeof saved?.workflowRevisionId === "string" ? saved.workflowRevisionId : "",
								pipelineId: typeof saved?.pipelineId === "string" && saved.pipelineId ? saved.pipelineId : "preset:quick",
								columnStatus: saved?.columnStatus === "backlog" ? "backlog" : "todo",
								kanbanCol: typeof saved?.kanbanCol === "string" ? saved.kanbanCol : "",
								boardTarget: saved?.boardTarget === "studio" ? "studio" : "taskBoard",
								policy: saved?.policy === "auto" ? "auto" : "review",
								task: typeof saved?.task === "string" ? saved.task : "",
								cwd: typeof saved?.cwd === "string" ? saved.cwd : "",
								manualCwd: Boolean(saved?.manualCwd),
								criteria: typeof saved?.criteria === "string" ? saved.criteria : "",
								triage: saved?.triage && typeof saved.triage === "object" ? saved.triage : null,
								pendingDraftId: typeof saved?.pendingDraftId === "string" ? saved.pendingDraftId : "",
								pendingItemId: typeof saved?.pendingItemId === "string" ? saved.pendingItemId : "",
								pendingCardId: typeof saved?.pendingCardId === "string" ? saved.pendingCardId : "",
								gitWorktree: Boolean(saved?.gitWorktree),
								gitBaseRef: typeof saved?.gitBaseRef === "string" ? saved.gitBaseRef : "",
								gitBranch: typeof saved?.gitBranch === "string" ? saved.gitBranch : ""
							};
						};
						const initRef = React.useRef(null);
						if (!initRef.current) initRef.current = initialDraftState(sessionId);
						const initState = initRef.current;
						const normalizeDockCwd = (v) => String(v ?? "").trim().replace(/[\\/]+$/, "").replace(/\\/g, "/").toLowerCase();
						const [open, setOpen] = React.useState(Boolean(props.defaultOpen || initState.open));
						const [data, setData] = React.useState({
							teamRevisions: [],
							workflowRevisions: [],
							items: [],
							runs: []
						});
						const [teamRevisionId, setTeam] = React.useState(initState.teamRevisionId);
						const [workflowRevisionId, setFlow] = React.useState(initState.workflowRevisionId);
						const [pipelineId, setPipelineId] = React.useState(initState.pipelineId);
						const [columnStatus, setColumnStatus] = React.useState(initState.columnStatus);
						const [kanbanCol, setKanbanCol] = React.useState(initState.kanbanCol);
						const [dockBoardTarget, setDockBoardTarget] = React.useState(initState.boardTarget);
						const [policy, setPolicy] = React.useState(initState.policy);
						const [draftSaveError, setDraftSaveError] = React.useState(false);
						const [dockConfirmState, setDockConfirmState] = React.useState(null);
						const dockConfirmAction = (opts) => new Promise((resolve) => setDockConfirmState({
							...opts ?? {},
							resolve
						}));
						const [task, setTask] = React.useState(initState.task);
						const [cwd, setCwd] = React.useState(initState.cwd);
						const [workspaceTitle, setWorkspaceTitle] = React.useState("");
						const [wsInfo, setWsInfo] = React.useState({
							workspaces: [],
							directoryPickerKind: null
						});
						const [dockBrowseData, setDockBrowseData] = React.useState(null);
						const [editingCwd, setEditingCwd] = React.useState(false);
						const [criteria, setCriteria] = React.useState(initState.criteria);
						const [showOptions, setShowOptions] = React.useState(false);
						const [gitWorktree, setGitWorktree] = React.useState(initState.gitWorktree);
						const [gitBaseRef, setGitBaseRef] = React.useState(initState.gitBaseRef);
						const [gitBranch, setGitBranch] = React.useState(initState.gitBranch);
						const [dockGitInfo, setDockGitInfo] = React.useState(null);
						const [triage, setTriage] = React.useState(initState.triage);
						const [triaging, setTriaging] = React.useState(false);
						const [creatingDraft, setCreatingDraft] = React.useState(false);
						const [pendingDraftId, setPendingDraftId] = React.useState(initState.pendingDraftId);
						const [pendingItemId, setPendingItemId] = React.useState(initState.pendingItemId);
						const [pendingCardId, setPendingCardId] = React.useState(initState.pendingCardId);
						const [busy, setBusy] = React.useState(false);
						const [error, setError] = React.useState("");
						const [notice, setNotice] = React.useState("");
						const [view, setView] = React.useState(null);
						const mounted = React.useRef(true);
						const selectedRunId = React.useRef(null);
						React.useRef(null);
						React.useRef(null);
						React.useRef(false);
						const runRequest = React.useRef(0);
						const catalogRequest = React.useRef(0);
						const workspaceRequest = React.useRef(0);
						const manualCwdRef = React.useRef(initState.manualCwd);
						const triageReqRef = React.useRef(0);
						const triageAbortRef = React.useRef(null);
						const pendingItemRevRef = React.useRef(0);
						const latestSessionRef = React.useRef(sessionId);
						latestSessionRef.current = sessionId;
						const prevSessionRef = React.useRef(sessionId);
						const hydratedSessionRef = React.useRef(sessionId);
						const prevGitCwdRef = React.useRef(normalizeDockCwd(initState.cwd));
						const latestDraftRef = React.useRef({
							task,
							criteria,
							cwd,
							pendingDraftId,
							pendingItemId,
							pendingCardId
						});
						latestDraftRef.current = {
							task,
							criteria,
							cwd,
							pendingDraftId,
							pendingItemId,
							pendingCardId
						};
						React.useEffect(() => {
							mounted.current = true;
							return () => {
								mounted.current = false;
								triageAbortRef.current?.abort?.();
							};
						}, []);
						async function load() {
							const sentSid = sessionId;
							const request = ++catalogRequest.current;
							const value = await call("catalog");
							if (mounted.current && request === catalogRequest.current && latestSessionRef.current === sentSid) {
								const revs = [...value.teamRevisions ?? value.revisions ?? []].sort(compareTeamRevs);
								const wfRevs = value.workflowRevisions ?? [];
								setData({
									...value,
									teamRevisions: revs,
									workflowRevisions: wfRevs,
									items: value.items ?? [],
									runs: value.runs ?? [],
									workspaces: value.workspaces ?? [],
									directoryPickerKind: value.directoryPickerKind ?? null
								});
								if (Array.isArray(value.workspaces) || value.directoryPickerKind) setWsInfo((cur) => ({
									workspaces: Array.isArray(value.workspaces) ? value.workspaces : cur.workspaces,
									directoryPickerKind: value.directoryPickerKind ?? cur.directoryPickerKind
								}));
								const cur = latestDraftRef.current;
								const linkedItem = cur.pendingItemId ? (value.items ?? []).find((it) => it.id === cur.pendingItemId) : null;
								if (cur.pendingItemId) if (!linkedItem || linkedItem.activeRunId || linkedItem.archivedAt || ["review", "done"].includes(linkedItem.status)) {
									setPendingItemId("");
									pendingItemRevRef.current = 0;
								} else pendingItemRevRef.current = linkedItem.revision;
								if (cur.pendingCardId) {
									const linkedCard = (getBoardService()?.snapshot?.()?.tasks ?? []).find((c) => c.id === cur.pendingCardId);
									if (!linkedCard || linkedCard.archivedAt || !["backlog", "todo"].includes(linkedCard.status)) setPendingCardId("");
									else if (linkedCard.integrations?.["team-studio"]?.teamRevisionId && !cur.pendingDraftId) {
										const boundRevId = linkedCard.integrations["team-studio"].teamRevisionId;
										if (revs.some((r) => r.id === boundRevId)) setTeam(boundRevId);
									}
								}
								if (cur.pendingDraftId) {
									const publishedNew = revs.find((r) => r.draftId === cur.pendingDraftId);
									if (publishedNew) {
										setTeam(publishedNew.id);
										setPendingDraftId("");
										if (!hasExternalBoard && publishedNew.team?.defaultPipelineId) {
											const mappedWf = mapPipelineToWorkflowRevisionId(publishedNew.team.defaultPipelineId, wfRevs);
											if (mappedWf) setFlow((current) => current || mappedWf);
										} else if (hasExternalBoard && publishedNew.team?.defaultPipelineId) setPipelineId((current) => !current || current === "preset:quick" ? publishedNew.team.defaultPipelineId : current);
										setTriage((curr) => curr ? {
											...curr,
											signature: buildTriageSignature({
												task: cur.task,
												criteria: cur.criteria,
												cwd: cur.cwd
											}),
											verdict: "match",
											recommendedTeamId: publishedNew.id,
											missingCapabilities: [],
											summary: `${t("triagePublishedReady")} «${publishedNew.team?.name ?? ""} · v${publishedNew.revision}». ${t("canConfirmStart")}`
										} : null);
										return;
									}
								}
								if (linkedItem?.teamRevisionId && revs.some((r) => r.id === linkedItem.teamRevisionId)) {
									setTeam(linkedItem.teamRevisionId);
									return value;
								}
								setTeam((current) => current === "" && cur.pendingItemId ? "" : current && revs.some((r) => r.id === current) ? current : revs[0]?.id || "");
							}
							return value;
						}
						async function loadWorkspace() {
							const sentSid = sessionId;
							const request = ++workspaceRequest.current;
							try {
								const ws = await call("session_workspace", { sessionId: sentSid ?? "" });
								if (mounted.current && request === workspaceRequest.current && latestSessionRef.current === sentSid) {
									setWorkspaceTitle(ws?.title ?? "");
									setWsInfo((cur) => ({
										workspaces: Array.isArray(ws?.workspaces) && ws.workspaces.length ? ws.workspaces : cur.workspaces,
										directoryPickerKind: ws?.directoryPickerKind ?? cur.directoryPickerKind
									}));
									if (!manualCwdRef.current && ws?.cwd) setCwd(ws.cwd);
								}
							} catch {}
						}
						async function fetchRun(id, { explicit = false } = {}) {
							if (!id) return;
							if (explicit) selectedRunId.current = id;
							else if (selectedRunId.current !== id) return;
							const request = ++runRequest.current;
							const value = await call("run_status", { id });
							if (mounted.current && request === runRequest.current && selectedRunId.current === id) setView(value.readOnly || value.recoveryRequired ? value : value.run ? value : {
								run: value,
								artifacts: [],
								messages: [],
								executions: [],
								pendingCommands: []
							});
						}
						const openRun = (id) => fetchRun(id, { explicit: true });
						const refreshSelectedRun = () => {
							const id = selectedRunId.current;
							return id ? fetchRun(id, { explicit: false }) : Promise.resolve();
						};
						const dockSync = useStudioChanges(async () => {
							await load();
							await refreshSelectedRun();
						}, open);
						React.useEffect(() => {
							if (prevSessionRef.current === sessionId) return;
							prevSessionRef.current = sessionId;
							hydratedSessionRef.current = "__SWITCHING__";
							triageReqRef.current += 1;
							triageAbortRef.current?.abort?.();
							triageAbortRef.current = null;
							catalogRequest.current += 1;
							workspaceRequest.current += 1;
							pendingItemRevRef.current = 0;
							const next = initialDraftState(sessionId);
							setOpen(next.open);
							setTask(next.task);
							setCriteria(next.criteria);
							setCwd(next.cwd);
							setWorkspaceTitle("");
							setDockBrowseData(null);
							setEditingCwd(false);
							setShowOptions(false);
							setTriage(next.triage);
							setTriaging(false);
							setCreatingDraft(false);
							setPendingDraftId(next.pendingDraftId);
							setPendingItemId(next.pendingItemId);
							setPendingCardId(next.pendingCardId);
							manualCwdRef.current = next.manualCwd;
							prevGitCwdRef.current = normalizeDockCwd(next.cwd);
							setTeam(next.teamRevisionId);
							setFlow(next.workflowRevisionId);
							setPipelineId(next.pipelineId);
							setColumnStatus(next.columnStatus);
							setKanbanCol(next.kanbanCol);
							setDockBoardTarget(next.boardTarget);
							setPolicy(next.policy);
							setDraftSaveError(false);
							setGitWorktree(next.gitWorktree);
							setGitBaseRef(next.gitBaseRef);
							setGitBranch(next.gitBranch);
							setDockGitInfo(null);
							setNotice("");
							setError("");
							setView(null);
							selectedRunId.current = null;
							runRequest.current++;
						}, [sessionId]);
						React.useEffect(() => {
							if (!open || !gitWorktree || !cwd.trim()) {
								if (!cwd.trim()) {
									setDockGitInfo(null);
									prevGitCwdRef.current = "";
									setGitBaseRef("");
								}
								return;
							}
							const normCwd = normalizeDockCwd(cwd);
							const cwdChanged = normCwd !== prevGitCwdRef.current;
							if (cwdChanged) {
								prevGitCwdRef.current = normCwd;
								setGitBaseRef("");
							}
							let cancelled = false;
							call("git_inspect", { cwd: cwd.trim() }).then((info) => {
								if (cancelled || !mounted.current) return;
								setDockGitInfo(info ?? null);
								if (info?.isGitRepo && info.defaultBaseRef && (cwdChanged || !gitBaseRef)) setGitBaseRef(info.defaultBaseRef);
								else if (cwdChanged && !info?.isGitRepo) setGitBaseRef("");
							}).catch(() => {
								if (!cancelled && mounted.current) setDockGitInfo(null);
							});
							return () => {
								cancelled = true;
							};
						}, [
							open,
							gitWorktree,
							cwd
						]);
						const saveDockDraftNow = (sid, payload) => {
							const res = writeDockDraft(sid, payload);
							if (mounted.current && latestSessionRef.current === sid) setDraftSaveError(!res?.ok);
							return res;
						};
						React.useEffect(() => {
							if (hydratedSessionRef.current !== sessionId) {
								hydratedSessionRef.current = sessionId;
								return;
							}
							if (!Boolean(open || task.trim() || criteria.trim() || pendingDraftId || pendingItemId || pendingCardId || triage || gitWorktree || kanbanCol)) {
								clearDockDraft(sessionId);
								setDraftSaveError(false);
								return;
							}
							const targetSid = sessionId;
							const payload = {
								open,
								teamRevisionId,
								workflowRevisionId,
								pipelineId,
								columnStatus,
								kanbanCol,
								boardTarget: dockBoardTarget,
								policy,
								task,
								cwd,
								manualCwd: manualCwdRef.current,
								criteria,
								triage,
								pendingDraftId,
								pendingItemId,
								pendingCardId,
								gitWorktree,
								gitBaseRef,
								gitBranch
							};
							const timer = setTimeout(() => {
								if (!mounted.current || latestSessionRef.current !== targetSid) return;
								saveDockDraftNow(targetSid, payload);
							}, 350);
							timer.unref?.();
							return () => clearTimeout(timer);
						}, [
							sessionId,
							open,
							teamRevisionId,
							workflowRevisionId,
							pipelineId,
							columnStatus,
							kanbanCol,
							dockBoardTarget,
							policy,
							task,
							cwd,
							criteria,
							triage,
							pendingDraftId,
							pendingItemId,
							pendingCardId,
							gitWorktree,
							gitBaseRef,
							gitBranch
						]);
						React.useEffect(() => {
							if (!open) return;
							load().catch((reason) => {
								if (mounted.current) setError(reason.message);
							});
							loadWorkspace();
						}, [open, sessionId]);
						async function toggle() {
							setOpen(!open);
						}
						async function work(fn) {
							if (busy) return;
							setBusy(true);
							setError("");
							try {
								await fn();
							} catch (reason) {
								if (mounted.current) setError(humanError(reason));
							} finally {
								if (mounted.current) setBusy(false);
							}
						}
						const signature = buildTriageSignature({
							task,
							criteria,
							cwd
						});
						const latestTriageSnapRef = React.useRef({
							signature,
							teamRevisionId,
							workflowRevisionId,
							pipelineId,
							policy,
							sessionId
						});
						latestTriageSnapRef.current = {
							signature,
							teamRevisionId,
							workflowRevisionId,
							pipelineId,
							policy,
							sessionId
						};
						React.useEffect(() => {
							triageReqRef.current += 1;
							triageAbortRef.current?.abort?.();
							triageAbortRef.current = null;
							setTriaging(false);
						}, [signature, sessionId]);
						const activeTriage = triage && triage.signature === signature ? triage : null;
						function buildDockGit() {
							if (!gitWorktree) return null;
							const cleanRepo = cwd.trim();
							const cleanBase = String(gitBaseRef || dockGitInfo?.defaultBaseRef || "").trim();
							const cleanBr = String(gitBranch ?? "").trim();
							return {
								enabled: true,
								...cleanRepo ? { repoRoot: cleanRepo } : {},
								...cleanBase ? { baseRef: cleanBase } : {},
								...cleanBr ? { branch: cleanBr } : {},
								autoCommit: true,
								cleanupOnDone: true
							};
						}
						function resetFormDraft() {
							if (pendingDraftId) clearDraftContext(pendingDraftId);
							setTask("");
							setCriteria("");
							setTriage(null);
							setPendingDraftId("");
							setPendingItemId("");
							pendingItemRevRef.current = 0;
							setPendingCardId("");
							setDockBrowseData(null);
							setKanbanCol("");
							setGitWorktree(false);
							setGitBaseRef("");
							setGitBranch("");
							setDockGitInfo(null);
							clearDockDraft(sessionId);
						}
						async function runTriage() {
							if (!task.trim() || triaging || busy) return;
							const reqId = ++triageReqRef.current;
							const sentSessionId = sessionId;
							const sentSig = signature;
							const sentTeam = teamRevisionId;
							const sentFlow = workflowRevisionId;
							const sentPipe = pipelineId;
							const sentPolicy = policy;
							triageAbortRef.current?.abort?.();
							const ctrl = typeof AbortController === "function" ? new AbortController() : null;
							triageAbortRef.current = ctrl;
							setTriaging(true);
							setError("");
							setNotice("");
							try {
								const res = await call("triage_task", {
									task: task.trim(),
									criteria: criteria.trim(),
									cwd: cwd.trim(),
									sessionId: sessionId ?? ""
								}, ctrl ? { signal: ctrl.signal } : {});
								if (!mounted.current || triageReqRef.current !== reqId || latestSessionRef.current !== sentSessionId) return;
								const snap = latestTriageSnapRef.current;
								if (snap.signature !== sentSig) return;
								const cur = latestDraftRef.current;
								const nextCriteria = !cur.criteria.trim() && res.suggestedCriteria ? res.suggestedCriteria : cur.criteria;
								if (res.suggestedCriteria) setCriteria((prev) => !prev.trim() ? res.suggestedCriteria : prev);
								const nextSig = buildTriageSignature({
									task: cur.task,
									criteria: nextCriteria,
									cwd: cur.cwd
								});
								setTriage({
									...res,
									signature: nextSig
								});
								if (res.recommendedTeamId && snap.teamRevisionId === sentTeam) setTeam(res.recommendedTeamId);
								if (res.recommendedPipelineId) {
									if (snap.pipelineId === sentPipe) setPipelineId(res.recommendedPipelineId);
									const nextWfId = res.recommendedWorkflowRevisionId || mapPipelineToWorkflowRevisionId(res.recommendedPipelineId, data.workflowRevisions);
									if (nextWfId && snap.workflowRevisionId === sentFlow) setFlow(nextWfId);
								}
								if (res.recommendedPolicy && snap.policy === sentPolicy) setPolicy(res.recommendedPolicy);
							} catch (reason) {
								if (reason?.name === "AbortError") return;
								if (mounted.current && triageReqRef.current === reqId && latestSessionRef.current === sentSessionId) setError(humanError(reason));
							} finally {
								if (triageAbortRef.current === ctrl) triageAbortRef.current = null;
								if (mounted.current && triageReqRef.current === reqId && latestSessionRef.current === sentSessionId) setTriaging(false);
							}
						}
						async function createDraftInStudio() {
							if (!activeTriage?.proposedTeam || creatingDraft || busy) return;
							const sentSid = sessionId;
							setCreatingDraft(true);
							setError("");
							try {
								const chosenDefaultPipeline = !hasExternalBoard && workflowRevisionId ? workflowRevisionId : pipelineId;
								const draft = await call("triage_create_draft", { team: chosenDefaultPipeline ? {
									...activeTriage.proposedTeam,
									defaultPipelineId: chosenDefaultPipeline
								} : activeTriage.proposedTeam });
								if (!mounted.current || latestSessionRef.current !== sentSid) return;
								let nextItemId = pendingItemId;
								let nextCardId = pendingCardId;
								const isRuLocale = t("lead") === "Координатор";
								const effectiveCriteria = criteria.trim() || activeTriage?.suggestedCriteria || (isRuLocale ? "Проверить полноту решения и соответствие постановке задачи." : "Verify solution completeness and compliance with task requirements.");
								if (draft?.id) {
									if (hasExternalBoard && dockBoardTarget === "taskBoard" && cwd.trim() && task.trim()) {
										const dockGit = buildDockGit();
										const created = await call("card_create", {
											...pendingCardId ? { cardId: pendingCardId } : {},
											sessionId: sentSid ?? "",
											teamRevisionId: "",
											pendingTeamDraftId: draft.id,
											pipelineId,
											status: "backlog",
											policy,
											task: task.trim(),
											criteria: effectiveCriteria,
											cwd: cwd.trim(),
											...dockGit ? { git: dockGit } : {},
											triage: {
												confirmedAt: Date.now(),
												signature,
												verdict: activeTriage.verdict,
												summary: activeTriage.summary,
												source: activeTriage.source
											},
											requireTriage: false
										});
										if (!mounted.current || latestSessionRef.current !== sentSid) return;
										nextCardId = created?.cardId ?? nextCardId;
										setPendingCardId(nextCardId);
									} else if (cwd.trim() && task.trim()) {
										const existingPending = pendingItemId ? data.items.find((it) => it.id === pendingItemId && !it.activeRunId && it.status === "backlog") : null;
										const dockGit = buildDockGit();
										const savedItem = await call("save_item", {
											...existingPending ? {
												id: existingPending.id,
												expectedRevision: existingPending.revision
											} : { expectedRevision: 0 },
											item: {
												title: task.trim().slice(0, 160),
												description: task.trim(),
												criteria: effectiveCriteria,
												cwd: cwd.trim(),
												teamRevisionId: null,
												pendingTeamDraftId: draft.id,
												...workflowRevisionId ? { workflowRevisionId } : {},
												...sentSid ? { originSessionId: sentSid } : {},
												...dockGit ? { git: dockGit } : {},
												context: {
													text: "",
													files: []
												},
												priority: 5
											}
										});
										if (!mounted.current || latestSessionRef.current !== sentSid) return;
										nextItemId = savedItem?.id ?? nextItemId;
										setPendingItemId(nextItemId);
									}
									setPendingDraftId(draft.id);
									if (!criteria.trim() && effectiveCriteria) setCriteria(effectiveCriteria);
									writeDraftContext(draft.id, {
										draftId: draft.id,
										sessionId: sentSid ?? "",
										itemId: nextItemId || null,
										cardId: nextCardId || null,
										title: task.trim().slice(0, 140),
										description: task.trim(),
										criteria: effectiveCriteria,
										cwd: cwd.trim(),
										savedAt: Date.now()
									});
									saveDockDraftNow(sentSid, {
										open: true,
										teamRevisionId,
										workflowRevisionId,
										pipelineId,
										columnStatus,
										kanbanCol,
										boardTarget: dockBoardTarget,
										policy,
										task,
										cwd,
										manualCwd: manualCwdRef.current,
										criteria: effectiveCriteria,
										triage: activeTriage,
										pendingDraftId: draft.id,
										pendingItemId: nextItemId,
										pendingCardId: nextCardId
									});
									try {
										window.localStorage.setItem("teamStudio.focusDraftId", draft.id);
									} catch {}
									try {
										window.localStorage.setItem("teamStudio.view", "teams");
									} catch {}
									try {
										window.dispatchEvent(new CustomEvent("team-studio:focus-draft", { detail: { draftId: draft.id } }));
									} catch {}
								}
								setNotice(t("triageDraftCreatedWait"));
								openStudio();
							} catch (reason) {
								if (mounted.current && latestSessionRef.current === sentSid) setError(humanError(reason));
							} finally {
								if (mounted.current && latestSessionRef.current === sentSid) setCreatingDraft(false);
							}
						}
						async function submit() {
							if (!sessionId || !teamRevisionId) return;
							const sentSid = sessionId;
							const isRuLocale = t("lead") === "Координатор";
							const effectiveCriteria = criteria.trim() || activeTriage?.suggestedCriteria || (isRuLocale ? "Проверить полноту решения и соответствие постановке задачи." : "Verify solution completeness and compliance with task requirements.");
							await work(async () => {
								const existingPending = pendingItemId ? data.items.find((it) => it.id === pendingItemId && !it.activeRunId && !it.archivedAt && !["done", "review"].includes(it.status)) : null;
								const expectedRev = existingPending ? existingPending.revision : pendingItemId ? pendingItemRevRef.current : 0;
								const dockGit = buildDockGit();
								const item = await call("save_item", {
									...pendingItemId ? {
										id: pendingItemId,
										expectedRevision: expectedRev
									} : { expectedRevision: 0 },
									item: {
										title: task.trim().slice(0, 160),
										description: task.trim(),
										criteria: effectiveCriteria,
										cwd: cwd.trim(),
										teamRevisionId,
										...workflowRevisionId ? { workflowRevisionId } : {},
										...dockGit ? { git: dockGit } : {},
										originSessionId: sentSid,
										context: {
											text: "",
											files: []
										},
										priority: 5
									}
								});
								if (item?.id && mounted.current && latestSessionRef.current === sentSid) {
									setPendingItemId(item.id);
									latestDraftRef.current.pendingItemId = item.id;
									pendingItemRevRef.current = item.revision;
									saveDockDraftNow(sentSid, {
										open,
										teamRevisionId,
										workflowRevisionId,
										pipelineId,
										columnStatus,
										kanbanCol,
										boardTarget: dockBoardTarget,
										policy,
										task,
										cwd,
										manualCwd: manualCwdRef.current,
										criteria: effectiveCriteria,
										triage,
										pendingDraftId,
										pendingItemId: item.id,
										pendingCardId,
										gitWorktree,
										gitBaseRef,
										gitBranch
									});
								}
								let started;
								try {
									started = await call("start_item", {
										id: item.id,
										expectedRevision: item.revision,
										idempotencyKey: identifier("chat-start")
									});
								} catch (startErr) {
									let fresh = (await load().catch(() => null))?.items?.find?.((it) => it.id === item.id) ?? null;
									if (!fresh) fresh = (await call("catalog").catch(() => null))?.items?.find?.((it) => it.id === item.id) ?? null;
									if (fresh && !fresh.activeRunId && !fresh.archivedAt && !["review", "done"].includes(fresh.status) && latestSessionRef.current === sentSid) pendingItemRevRef.current = fresh.revision;
									throw new Error(`${t("itemSavedStartFailed")} ${humanError(startErr)}`);
								}
								if (!mounted.current || latestSessionRef.current !== sentSid) return;
								setNotice(t("dockCreated"));
								resetFormDraft();
								await load();
								await openRun((started.run ?? started).id);
							});
						}
						async function saveToStudioBoard(startKanbanStatus = kanbanCol) {
							const sentSid = sessionId;
							const isRuLocale = t("lead") === "Координатор";
							const effectiveCriteria = criteria.trim() || activeTriage?.suggestedCriteria || (isRuLocale ? "Проверить результат и соответствие постановке." : "Verify result and compliance with task requirements.");
							await work(async () => {
								const existingPending = pendingItemId ? data.items.find((it) => it.id === pendingItemId && !it.activeRunId && !it.archivedAt && !["done", "review"].includes(it.status)) : null;
								const expectedRev = existingPending ? existingPending.revision : pendingItemId ? pendingItemRevRef.current : 0;
								const dockGit = buildDockGit();
								const saved = await call("save_item", {
									...pendingItemId ? {
										id: pendingItemId,
										expectedRevision: expectedRev
									} : { expectedRevision: 0 },
									item: {
										title: task.trim().slice(0, 160),
										description: task.trim(),
										criteria: effectiveCriteria,
										cwd: cwd.trim(),
										teamRevisionId: teamRevisionId || null,
										...!teamRevisionId && pendingDraftId ? { pendingTeamDraftId: pendingDraftId } : {},
										...workflowRevisionId ? { workflowRevisionId } : {},
										...sentSid ? { originSessionId: sentSid } : {},
										...dockGit ? { git: dockGit } : {},
										context: {
											text: "",
											files: []
										},
										priority: 5
									}
								});
								if (saved?.id && mounted.current && latestSessionRef.current === sentSid) {
									setPendingItemId(saved.id);
									latestDraftRef.current.pendingItemId = saved.id;
									pendingItemRevRef.current = saved.revision;
									saveDockDraftNow(sentSid, {
										open,
										teamRevisionId,
										workflowRevisionId,
										pipelineId,
										columnStatus,
										kanbanCol,
										boardTarget: dockBoardTarget,
										policy,
										task,
										cwd,
										manualCwd: manualCwdRef.current,
										criteria: effectiveCriteria,
										triage,
										pendingDraftId,
										pendingItemId: saved.id,
										pendingCardId,
										gitWorktree,
										gitBaseRef,
										gitBranch
									});
								}
								const colToMove = typeof startKanbanStatus === "string" && startKanbanStatus.startsWith("col:") && teamRevisionId ? startKanbanStatus : "";
								if (colToMove && saved?.id) try {
									await call("move_item", {
										id: saved.id,
										expectedRevision: saved.revision,
										status: colToMove
									});
								} catch (moveErr) {
									let fresh = (await load().catch(() => null))?.items?.find?.((it) => it.id === saved.id) ?? null;
									if (!fresh) fresh = (await call("catalog").catch(() => null))?.items?.find?.((it) => it.id === saved.id) ?? null;
									if (fresh && !fresh.activeRunId && !fresh.archivedAt && !["review", "done"].includes(fresh.status) && latestSessionRef.current === sentSid) pendingItemRevRef.current = fresh.revision;
									throw new Error(`${t("itemSavedMoveFailed")} ${humanError(moveErr)}`);
								}
								if (!mounted.current || latestSessionRef.current !== sentSid) return;
								setNotice(`${t("dockToBoardCreated")} ${task.trim().slice(0, 80)}`);
								resetFormDraft();
								await load();
							});
						}
						async function toBoard(backlogOnly = false) {
							const sentSid = sessionId;
							await work(async () => {
								const triageMeta = activeTriage && !backlogOnly ? {
									confirmedAt: Date.now(),
									signature,
									verdict: activeTriage.verdict,
									summary: activeTriage.summary,
									source: activeTriage.source
								} : void 0;
								const dockGit = buildDockGit();
								const created = await call("card_create", {
									...pendingCardId ? { cardId: pendingCardId } : {},
									sessionId: sentSid ?? "",
									teamRevisionId,
									...!teamRevisionId && pendingDraftId ? { pendingTeamDraftId: pendingDraftId } : {},
									pipelineId,
									status: backlogOnly ? "backlog" : columnStatus,
									policy,
									task: task.trim(),
									criteria: criteria.trim(),
									cwd: cwd.trim(),
									...dockGit ? { git: dockGit } : {},
									...triageMeta ? { triage: triageMeta } : {},
									requireTriage: Boolean(backlogOnly && teamRevisionId)
								});
								if (!mounted.current || latestSessionRef.current !== sentSid) return;
								setNotice(`${t("dockToBoardCreated")} ${created.title} (${created.cardId})`);
								resetFormDraft();
							});
						}
						if (data.readOnly || data.recoveryRequired || view?.readOnly || view?.recoveryRequired) return h("div", { className: "tsn tsn-dock" }, h("style", null, CSS), h(StorageUnavailable, {
							value: view?.readOnly ? view : data,
							onRefresh: () => work(async () => {
								await load();
								setView(null);
							})
						}));
						const teamOpts = shortRevisionOptions(data, "team");
						const hasRealTeams = (data.teamRevisions ?? []).some((r) => !isSmokeFixture(r));
						const folderBase = workspaceTitle || cwd.split(/[\\/]/).filter(Boolean).at(-1) || t("empty");
						const dockWorkspaces = collectWorkspaceChoices(wsInfo.workspaces.length ? wsInfo.workspaces : data.workspaces ?? [], data.items ?? []);
						const dockPickerKind = wsInfo.directoryPickerKind ?? data.directoryPickerKind ?? null;
						const matchedDockWs = cwd ? dockWorkspaces.find((w) => normalizeClientPath(w.path) === normalizeClientPath(cwd)) : null;
						const dockBoardTasks = hasExternalBoard ? getBoardService()?.snapshot?.()?.tasks ?? [] : [];
						const dockPrefillList = (hasExternalBoard ? dockBoardTasks : data.items ?? []).filter((it) => !ITEM_SERVICE_RE.test(it?.title ?? "")).sort((a, b) => Number(b?.updatedAt ?? 0) - Number(a?.updatedAt ?? 0)).slice(0, 25);
						function applyDockPrefill(pickedId) {
							if (!pickedId) return;
							if (hasExternalBoard) {
								const card = dockBoardTasks.find((c) => c.id === pickedId);
								if (!card) return;
								const ext = card.integrations?.["team-studio"] ?? {};
								const extCwd = String(ext.cwd || dockWorkspaces.find((w) => w.id === card.workspaceId)?.path || "").trim();
								setTask(String(card.prompt || card.description || card.title || "").trim());
								setCriteria(String(ext.criteria || "").trim());
								if (extCwd) {
									manualCwdRef.current = true;
									setCwd(extCwd);
									setWorkspaceTitle("");
									setEditingCwd(false);
								}
								if (ext.teamRevisionId && (data.teamRevisions ?? []).some((r) => r.id === ext.teamRevisionId)) setTeam(ext.teamRevisionId);
								if (ext.pipelineId) setPipelineId(ext.pipelineId);
								if (ext.policy === "auto" || ext.policy === "review") setPolicy(ext.policy);
								setGitWorktree(Boolean(ext.git?.enabled));
								setGitBaseRef(ext.git?.baseRef || "");
								setGitBranch("");
							} else {
								const it = (data.items ?? []).find((v) => v.id === pickedId);
								if (!it) return;
								const pre = prefillItemFrom(it, data);
								setTask(pre.description || pre.title);
								setCriteria(pre.criteria);
								if (pre.cwd) {
									manualCwdRef.current = true;
									setCwd(pre.cwd);
									setWorkspaceTitle("");
									setEditingCwd(false);
								}
								setTeam(pre.teamRevisionId || "");
								if (pre.workflowRevisionId) setFlow(pre.workflowRevisionId);
								setGitWorktree(Boolean(pre.git?.enabled));
								setGitBaseRef(pre.git?.baseRef || "");
								setGitBranch("");
							}
							setTriage(null);
							setPendingDraftId("");
							setPendingItemId("");
							setPendingCardId("");
							setDockBrowseData(null);
						}
						async function dockBrowseLoad(targetPath) {
							try {
								const listing = await call("browse_directory", targetPath ? { path: targetPath } : {});
								if (mounted.current) setDockBrowseData(listing);
							} catch (err) {
								if (mounted.current) setError(humanError(err));
							}
						}
						const isRuLocale = t("lead") === "Координатор";
						const pipelineOptions = [...BUILTIN_PIPELINES.map((p) => ({
							value: p.id,
							label: localizedPipelineName(p, isRuLocale)
						})), ...revisions(data, "workflow").filter((record) => !presetIdForDraftId(record.draftId)).map((record) => ({
							value: record.id,
							label: `${localizedPipelineName({
								id: record.draftId || record.id,
								name: record.workflow.name
							}, isRuLocale)} · v${record.revision}`
						}))];
						const workflowOptions = [{
							value: "",
							label: t("noWorkflow")
						}, ...shortRevisionOptions(data, "workflow")];
						const selectedTeamObj = (data.teamRevisions ?? []).find((r) => r.id === teamRevisionId)?.team;
						const selectedKanbanCols = selectedTeamObj?.kanbanColumns ?? [];
						const effectiveDockKanbanCol = selectedKanbanCols.some((c) => `col:${c.id}` === kanbanCol) ? kanbanCol : "";
						const selectedCoordMode = selectedTeamObj?.coordinatorMode ?? "gatekeeper";
						const archivedIds = new Set((data.items ?? []).filter((item) => item.archivedAt).map((item) => item.id));
						const externalDockIds = new Set((data.items ?? []).filter((item) => item.externalTaskId).map((item) => item.id));
						const itemIds = new Set(data.items.filter((item) => !item.externalTaskId && !item.archivedAt && item.originSessionId === sessionId).map((item) => item.id));
						const chatRuns = data.runs.filter((run) => !externalDockIds.has(run.itemId) && !archivedIds.has(run.itemId) && (itemIds.has(run.itemId) || !run.snapshot?.item?.externalTaskId && run.snapshot?.item?.originSessionId === sessionId)).slice(0, 10);
						const dockSseBadgeCls = dockSync.status === "error" || dockSync.lastError ? "badge badge-danger" : dockSync.status === "connected" ? "badge badge-ok" : dockSync.status === "polling" ? "badge badge-info" : "badge badge-warn";
						const dockSseLabel = dockSync.status === "error" || dockSync.lastError ? t("sseError") : dockSync.status === "connected" ? t("sseLive") : dockSync.status === "polling" ? t("ssePolling") : t(dockSync.status === "connecting" ? "sseConnecting" : "sseReconnecting");
						const useExternalTarget = hasExternalBoard && dockBoardTarget === "taskBoard";
						return h("div", {
							className: "tsn tsn-dock",
							"data-build": buildId,
							"data-dock-open": open ? "true" : "false"
						}, h("style", null, CSS), h("div", { className: "dock-card stack" }, h("div", { className: "row between" }, h("div", { className: "row" }, !props.heroMode && button(t("dockTitle"), toggle, { "aria-expanded": open }), open && h("span", { className: "badge badge-info" }, t("triageHelperBadge")), open && h("span", {
							className: dockSseBadgeCls,
							"data-dock-sse-status": dockSync.status,
							"data-last-synced": dockSync.lastSyncedAt ?? "",
							title: dockSync.lastError || ""
						}, dockSseLabel), open && draftSaveError && h("span", {
							className: "badge badge-danger",
							"data-dock-draft-error": "true"
						}, t("dockDraftSaveError"))), open && h("div", { className: "row" }, h("span", { className: "small muted" }, t("dockContextNote")), button(t("dockOpenStudioBtn"), () => {
							if (typeof props.onCloseHero === "function") props.onCloseHero();
							openStudio();
						}, { className: "tsn-pill-btn" }))), open && h("div", {
							className: "stack",
							"data-dock-mode": useExternalTarget ? "task-board" : "studio"
						}, !useExternalTarget && !sessionId && h("p", { className: "error" }, t("noOrigin")), !hasRealTeams && !activeTriage && h("div", { className: "tsn-callout stack" }, h("span", { className: "small" }, t("dockNoTeamsHint")), h("div", { className: "row" }, button(t("dockCreateTeamBtn"), openStudio), button(t("refresh"), () => work(async () => {
							await load();
							await loadWorkspace();
						}), { disabled: busy }))), error && h("p", {
							role: "alert",
							className: "error"
						}, error), notice && h("p", {
							role: "status",
							className: "success"
						}, notice), h("div", { className: "tsn-pill-bar" }, hasExternalBoard && h("select", {
							className: "tsn-pill-select",
							"data-dock-board-target": "true",
							"aria-label": t("dockBoardTargetLabel"),
							value: dockBoardTarget,
							onChange: (e) => {
								if (e.target.value) setDockBoardTarget(e.target.value);
							}
						}, h("option", { value: "taskBoard" }, t("dockBoardTargetExternal")), h("option", { value: "studio" }, t("dockBoardTargetStudio"))), h("select", {
							className: "tsn-pill-select accent",
							"aria-label": t("teamVersion"),
							value: teamRevisionId,
							onChange: (e) => {
								const val = e.target.value;
								setTeam(val);
								if (val) {
									setPendingDraftId("");
									const pickedTeam = (data.teamRevisions ?? []).find((r) => r.id === val)?.team;
									if (pickedTeam?.defaultPipelineId) if (useExternalTarget) setPipelineId(pickedTeam.defaultPipelineId);
									else {
										const mappedWf = mapPipelineToWorkflowRevisionId(pickedTeam.defaultPipelineId, data.workflowRevisions);
										if (mappedWf) setFlow(mappedWf);
									}
								}
							}
						}, ...teamOpts.map((o) => h("option", {
							key: o.value,
							value: o.value
						}, o.label)), h("option", {
							key: "__unassigned__",
							value: ""
						}, t("noTeamUnassigned"))), useExternalTarget ? h("select", {
							className: "tsn-pill-select",
							"aria-label": t("dockPipeline"),
							value: pipelineId,
							onChange: (e) => {
								if (e.target.value) setPipelineId(e.target.value);
							}
						}, pipelineOptions.map((o) => h("option", {
							key: o.value,
							value: o.value
						}, o.label))) : h("select", {
							className: "tsn-pill-select",
							"aria-label": t("flowVersion"),
							value: workflowRevisionId,
							onChange: (e) => setFlow(e.target.value)
						}, workflowOptions.map((o) => h("option", {
							key: o.value,
							value: o.value
						}, o.label))), useExternalTarget && h("select", {
							className: "tsn-pill-select",
							"aria-label": t("dockPolicy"),
							value: policy,
							onChange: (e) => {
								if (e.target.value) setPolicy(e.target.value);
							}
						}, h("option", { value: "review" }, t("dockPolicyReview")), h("option", { value: "auto" }, t("dockPolicyAuto"))), useExternalTarget && selectedKanbanCols.length === 0 && h("select", {
							className: "tsn-pill-select",
							"aria-label": t("dockColumn"),
							value: columnStatus,
							onChange: (e) => {
								if (e.target.value) setColumnStatus(e.target.value);
							}
						}, h("option", { value: "todo" }, t("dockTodo")), h("option", { value: "backlog" }, t("dockBacklog"))), !useExternalTarget && selectedKanbanCols.length > 0 && h("select", {
							className: "tsn-pill-select",
							"data-dock-kanban-column": "true",
							"aria-label": t("initialColumnLabel"),
							value: effectiveDockKanbanCol,
							onChange: (e) => setKanbanCol(e.target.value)
						}, h("option", { value: "" }, t("initialColumnBacklog")), ...selectedKanbanCols.map((c) => h("option", {
							key: c.id,
							value: `col:${c.id}`
						}, `▶ ${c.title} (${c.role})`))), selectedTeamObj && h("span", { className: "badge" }, (isRuLocale ? COORDINATOR_MODE_PRESETS[selectedCoordMode]?.badgeRu : COORDINATOR_MODE_PRESETS[selectedCoordMode]?.badgeEn || COORDINATOR_MODE_PRESETS[selectedCoordMode]?.badgeRu) ?? selectedCoordMode), dockWorkspaces.length > 0 ? h("select", {
							className: "tsn-pill-select",
							"data-dock-workspace-select": "true",
							"aria-label": t("workspaceSelectLabel"),
							title: cwd || "",
							value: editingCwd ? "__custom__" : matchedDockWs ? matchedDockWs.path : cwd || "",
							onChange: (e) => {
								const val = e.target.value;
								if (val === "__custom__") {
									setEditingCwd(true);
									return;
								}
								if (!val) return;
								const found = dockWorkspaces.find((w) => w.path === val);
								manualCwdRef.current = true;
								setCwd(val);
								setWorkspaceTitle(found?.title ?? "");
								setEditingCwd(false);
								setDockBrowseData(null);
							}
						}, ...dockWorkspaces.map((w) => h("option", {
							key: w.path,
							value: w.path,
							title: w.path
						}, `📁 ${w.title}${w.source === "recent" ? ` (${t("workspaceRecentBadge")})` : ""}`)), cwd && !matchedDockWs && !editingCwd && h("option", {
							key: "__current__",
							value: cwd
						}, `📁 ${folderBase}`), h("option", { value: "__custom__" }, t("workspaceCustomOption"))) : button(`📁 ${folderBase} ✎`, () => setEditingCwd(!editingCwd), {
							className: "tsn-pill-btn",
							title: cwd || ""
						}), dockPickerKind === "native" && button("📂", () => work(async () => {
							const res = await call("pick_directory", {});
							if (res?.picked && mounted.current) {
								manualCwdRef.current = true;
								setCwd(res.picked);
								setWorkspaceTitle(res.title || "");
								setEditingCwd(false);
								if (Array.isArray(res.workspaces)) setWsInfo((cur) => ({
									...cur,
									workspaces: res.workspaces
								}));
							}
						}), {
							className: "tsn-pill-btn",
							title: t("workspaceBrowseBtn"),
							disabled: busy
						}), dockPickerKind === "browse" && button("📂", () => {
							if (dockBrowseData) setDockBrowseData(null);
							else dockBrowseLoad(cwd || void 0);
						}, {
							className: "tsn-pill-btn",
							title: t("workspaceBrowseBtn"),
							disabled: busy
						}), button(gitWorktree ? t("dockGitToggleActive") : t("dockGitToggle"), () => setGitWorktree(!gitWorktree), {
							className: `tsn-pill-btn${gitWorktree ? " selected" : ""}`,
							"data-dock-git-toggle": "true",
							"aria-pressed": gitWorktree,
							title: t("bsGitEnable")
						}), dockPrefillList.length > 0 && h("select", {
							className: "tsn-pill-select",
							"data-dock-prefill-select": "true",
							"aria-label": t("prefillFromExisting"),
							value: "",
							onChange: (e) => applyDockPrefill(e.target.value)
						}, h("option", { value: "" }, t("dockPrefillPlaceholder")), ...dockPrefillList.map((it) => h("option", {
							key: it.id,
							value: it.id
						}, `📋 ${String(it.title ?? "").slice(0, 48)}`)))), renderStageChain({
							pipelineId: useExternalTarget ? pipelineId : selectedTeamObj?.defaultPipelineId || "preset:quick",
							workflowRevisionId: useExternalTarget ? "" : workflowRevisionId || mapPipelineToWorkflowRevisionId(selectedTeamObj?.defaultPipelineId, data.workflowRevisions),
							workflowRevisions: data.workflowRevisions,
							teamObj: selectedTeamObj,
							onCustomize: () => {
								try {
									window.localStorage.setItem("teamStudio.view", "workflows");
								} catch {}
								try {
									window.dispatchEvent(new CustomEvent("team-studio:open-tab", { detail: { tab: "workflows" } }));
								} catch {}
								openStudio();
							}
						}), editingCwd && field(t("cwd"), cwd, (v) => {
							manualCwdRef.current = true;
							setCwd(v);
						}), gitWorktree && h("div", {
							className: "tsn-triage-card ok row",
							"data-dock-git-bar": "true",
							style: {
								gap: "8px",
								padding: "6px 10px"
							}
						}, h("span", {
							className: "small",
							style: { fontWeight: 600 }
						}, t("dockGitBarLabel")), Array.isArray(dockGitInfo?.branches) && dockGitInfo.branches.length > 0 ? h("select", {
							"data-dock-git-base": "true",
							value: gitBaseRef || dockGitInfo.defaultBaseRef || dockGitInfo.branches[0] || "",
							onChange: (e) => setGitBaseRef(e.target.value),
							style: {
								width: "auto",
								minWidth: "120px",
								padding: "4px 8px"
							}
						}, ...dockGitInfo.branches.map((br) => h("option", {
							key: br,
							value: br
						}, `${t("dockGitBasePrefix")} ${br}`))) : h("input", {
							"data-dock-git-base": "true",
							value: gitBaseRef,
							placeholder: t("dockGitBasePlaceholder"),
							onChange: (e) => setGitBaseRef(e.target.value),
							style: {
								width: "130px",
								padding: "4px 8px"
							}
						}), h("input", {
							"data-dock-git-branch": "true",
							value: gitBranch,
							placeholder: t("bsGitBranchAuto"),
							onChange: (e) => setGitBranch(e.target.value),
							style: {
								flex: "1 1 160px",
								minWidth: "140px",
								padding: "4px 8px"
							}
						}), dockGitInfo && !dockGitInfo.isGitRepo && h("span", { className: "badge badge-warn" }, `⚠ ${t("bsGitNotRepo")}`)), dockBrowseData && h("div", {
							className: "tsn-triage-card stack",
							style: { gap: "6px" }
						}, h("div", { className: "row between" }, h("div", { className: "row" }, ...(dockBrowseData.crumbs ?? []).map((c) => button(c.name, () => dockBrowseLoad(c.path), {
							key: c.path,
							className: "tsn-pill-btn"
						}))), h("div", { className: "row" }, button(t("workspaceUseCurrentDir"), () => {
							manualCwdRef.current = true;
							setCwd(dockBrowseData.path);
							setWorkspaceTitle("");
							setEditingCwd(false);
							setDockBrowseData(null);
						}, { className: "primary" }), button(t("close"), () => setDockBrowseData(null)))), h("div", {
							className: "row",
							style: {
								maxHeight: "120px",
								overflow: "auto"
							}
						}, ...(dockBrowseData.entries ?? []).map((ent) => button(`📁 ${ent.name}`, () => dockBrowseLoad(ent.path), {
							key: ent.path,
							className: "tsn-pill-btn"
						})))), (pendingItemId || pendingCardId) && h("div", {
							className: `tsn-triage-card ${teamRevisionId && !pendingDraftId ? "ok" : "warn"}`,
							"data-dock-deferred-card": pendingItemId || pendingCardId
						}, h("div", { className: "row between" }, h("span", { className: "small" }, teamRevisionId && !pendingDraftId ? t("dockDeferredReady") : t("dockDeferredPending")), button(t("dockClearDraft"), resetFormDraft, {
							disabled: busy,
							className: "tsn-pill-btn"
						}))), h("textarea", {
							rows: 3,
							placeholder: t("dockTask"),
							value: task,
							onChange: (e) => setTask(e.target.value),
							"aria-label": t("dockTask")
						}), h("div", { className: "tsn-criteria-inline" }, h("strong", null, `${t("criteria")}:`), h("input", {
							value: criteria,
							placeholder: t("dockCriteriaPlaceholder"),
							onChange: (e) => setCriteria(e.target.value),
							"aria-label": t("criteria")
						})), activeTriage ? h("div", {
							className: `tsn-triage-card ${activeTriage.verdict === "match" ? "ok" : "warn"}`,
							"data-triage-helper": "result",
							"data-triage-verdict": activeTriage.verdict
						}, h("div", { className: "row between" }, h("div", { className: "row" }, h("span", { className: "badge badge-info" }, activeTriage.source === "ai" ? t("triageAiBadge") : t("triageAutoBadge")), h("span", { className: `badge ${activeTriage.verdict === "match" ? "badge-ok" : "badge-warn"}` }, activeTriage.verdict === "match" ? t("triageMatchOk") : t("triageNeedCreate"))), button(triaging ? t("dockTriaging") : t("triageReevaluate"), runTriage, {
							disabled: busy || triaging,
							className: "tsn-pill-btn"
						})), h("div", { className: "small" }, activeTriage.summary), Array.isArray(activeTriage.missingCapabilities) && activeTriage.missingCapabilities.length > 0 && h("div", { className: "small muted" }, activeTriage.missingCapabilities.join(" · ")), activeTriage.proposedTeam && h("div", { className: "row" }, button(creatingDraft ? t("dockCreatingDraft") : t("dockCreateDraftBtn"), createDraftInStudio, {
							disabled: busy || creatingDraft,
							className: activeTriage.verdict === "create_team" || !hasRealTeams ? "primary" : "tsn-pill-btn"
						}))) : h("div", {
							className: "tsn-triage-card",
							"data-triage-helper": "idle"
						}, h("div", { className: "row between" }, h("span", { className: "badge badge-info" }, t("triageHelperBadge")), button(triaging ? t("dockTriaging") : t("triageFindBtn"), runTriage, {
							disabled: busy || triaging || !task.trim(),
							className: "primary"
						})), h("div", { className: "small muted" }, task.trim() ? t("triageHelperIdleHint") : t("triageHelperEmptyHint"))), useExternalTarget ? h("div", { className: "row" }, button(t("dockStep2Confirm"), () => toBoard(false), {
							disabled: busy || triaging || creatingDraft || !activeTriage || !teamRevisionId || !task.trim() || !cwd.trim(),
							className: activeTriage && activeTriage.verdict === "match" ? "primary" : ""
						}), (columnStatus === "backlog" || !teamRevisionId) && button(teamRevisionId ? t("dockSaveBacklogOnly") : t("dockSaveUnassigned"), () => toBoard(true), { disabled: busy || triaging || creatingDraft || !task.trim() || !cwd.trim() }), button(t("dockOpenBoard"), openBoardPanel), (task.trim() || criteria.trim() || pendingDraftId) && button(t("dockClearDraft"), resetFormDraft, { disabled: busy }), button(t("refresh"), () => work(async () => {
							await load();
							await loadWorkspace();
						}), { disabled: busy })) : h("div", { className: "row" }, button(activeTriage ? t("dockRunTeamConfirm") : t("dockSend"), submit, {
							disabled: busy || triaging || creatingDraft || !sessionId || !teamRevisionId || !task.trim() || !cwd.trim(),
							className: activeTriage && activeTriage.verdict === "match" ? "primary" : ""
						}), button(teamRevisionId ? t("dockSaveStudioBoard") : t("dockSaveUnassigned"), () => saveToStudioBoard(effectiveDockKanbanCol), { disabled: busy || triaging || creatingDraft || !task.trim() || !cwd.trim() }), button(`${t("board")} ↗`, openStudioBoard), (task.trim() || criteria.trim() || pendingDraftId) && button(t("dockClearDraft"), resetFormDraft, { disabled: busy }), button(t("refresh"), () => work(async () => {
							await load();
							await loadWorkspace();
							await refreshSelectedRun();
							dockSync.markSynced?.();
						}), { disabled: busy })), !useExternalTarget && chatRuns.map((run) => button(`${run.snapshot?.item?.title ?? run.id} · ${status(run.status)}`, () => work(() => openRun(run.id)), {
							key: run.id,
							disabled: busy,
							className: "list-button"
						})), !useExternalTarget && view && h(RunViewer, {
							key: view.run.id,
							record: view.run,
							artifacts: view.artifacts ?? [],
							messages: view.messages ?? [],
							executions: view.executions ?? [],
							pendingCommands: view.pendingCommands ?? [],
							actions: view.actions,
							busy,
							work,
							onConfirm: dockConfirmAction,
							refresh: async () => {
								await refreshSelectedRun();
								await load();
							},
							onClose: () => {
								selectedRunId.current = null;
								runRequest.current++;
								setView(null);
							},
							onOpenSession: openSession,
							item: (data.items ?? []).find((it) => it.id === view.run.itemId) ?? null,
							itemActions: data.itemActions?.[view.run.itemId] ?? null,
							waitingChat: data.waitingChatByItem?.[view.run.itemId] ?? null,
							onRunUpdated: async (nextRun) => {
								await load();
								const nextId = nextRun?.run?.id ?? nextRun?.id;
								if (nextId) await openRun(nextId);
								else await refreshSelectedRun();
							},
							...buildFixRouteProps(view.run, data, load, openRun)
						})), h(ConfirmDialog, {
							state: dockConfirmState,
							onResolve: setDockConfirmState
						})));
					}
					function HeroDock(props) {
						useLocale();
						const [drawerOpen, setDrawerOpen] = React.useState(false);
						return h("div", {
							className: "tsn tsn-hero-dock",
							"data-build": buildId
						}, h("style", null, CSS), button(`👥 ${t("heroOpenDock")}`, () => setDrawerOpen(true), {
							className: "tsn-pill-btn",
							"data-hero-open-dock": "true",
							"aria-expanded": drawerOpen
						}), h(DetailDrawer, {
							open: drawerOpen,
							title: t("dockTitle"),
							onClose: () => setDrawerOpen(false)
						}, drawerOpen && h(Dock, {
							...props,
							heroMode: true,
							defaultOpen: true,
							onCloseHero: () => setDrawerOpen(false)
						})));
					}
					const StudioErrorBoundary = typeof React?.Component === "function" ? class StudioErrorBoundary extends React.Component {
						constructor(props) {
							super(props);
							this.state = { error: null };
						}
						static getDerivedStateFromError(error) {
							return { error: error ?? /* @__PURE__ */ new Error("Render error") };
						}
						render() {
							if (this.state.error) return h("div", {
								className: "tsn",
								role: "alert",
								"data-ts-error-boundary": this.props.slotName || "team-studio"
							}, h("style", null, CSS), h("div", {
								className: "tsn-triage-card err stack",
								style: { margin: "8px 0" }
							}, h("strong", null, t("errorBoundaryTitle")), h("span", { className: "small" }, String(this.state.error?.message || t("errorBoundaryBody"))), h("div", { className: "row" }, button(t("errorBoundaryRetry"), () => this.setState({ error: null }), { className: "tsn-pill-btn" }))));
							return this.props.children;
						}
					} : null;
					const wrapWithBoundary = (Component, slotName) => {
						if (!Component || !StudioErrorBoundary) return Component;
						return function WrappedStudioSlot(props) {
							return h(StudioErrorBoundary, { slotName }, h(Component, props));
						};
					};
					ctx.slots.inject("main", () => ctx.slots.register({
						name: "main",
						key: "team-studio"
					}, wrapWithBoundary(App, "main")));
					ctx.slots.inject("sidebar.panellist", () => ctx.slots.register({
						name: "sidebar.panellist",
						id: "team-studio",
						order: 30,
						label: () => t("title")
					}, Icon));
					ctx.slots.inject("conversation.composer.dock", () => ctx.slots.register({
						name: "conversation.composer.dock",
						id: "team-studio",
						order: 15
					}, wrapWithBoundary(Dock, "conversation.composer.dock")));
					ctx.slots.inject("conversation.hero.options", () => ctx.slots.register({
						name: "conversation.hero.options",
						id: "team-studio-hero",
						order: 15
					}, wrapWithBoundary(HeroDock, "conversation.hero.options")));
					ctx.slots.inject("task-board.detail.section", () => ctx.slots.register({
						name: "task-board.detail.section",
						id: "team-studio",
						order: 20
					}, wrapWithBoundary(BoardSeats.DetailSection, "task-board.detail.section")));
					ctx.slots.inject("task-board.card.decoration", () => ctx.slots.register({
						name: "task-board.card.decoration",
						id: "team-studio",
						order: 20
					}, wrapWithBoundary(BoardSeats.CardDecoration, "task-board.card.decoration")));
					if (BoardSeats.SettingsSection) ctx.slots.inject("task-board.settings.section", () => ctx.slots.register({
						name: "task-board.settings.section",
						id: "team-studio",
						order: 20
					}, wrapWithBoundary(BoardSeats.SettingsSection, "task-board.settings.section")));
				}
			};
		}
	});
	//#endregion
})();
