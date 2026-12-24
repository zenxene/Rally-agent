// Renderer mirror of the supervisor's task board. The supervisor owns task facts; this hook only adapts them.

import { useCallback, useEffect, useRef, useState } from "react";
import type { TaskBoard, TaskView } from "../../shared/task";
import { applyTask } from "../../shared/cloud-state";
import { IpcChannel } from "../../shared/ipc";
import { cloudRead } from "./cloud-cache";
import type { Task } from "./data";
import { messagesOf } from "./task-messages";



export interface TaskBoardState {
	tasks: Task[];
	board: TaskBoard;
	approve(taskId: string): Promise<void>;
	cancel(taskId: string): Promise<void>;
	setAutoApprove(enabled: boolean): Promise<void>;
}

export function useTasks(): TaskBoardState {
	const api = window.rally.tasks;
	const [board, setBoard] = useState<TaskBoard>(() => cloudRead<TaskBoard>(IpcChannel.tasksState) ?? { tasks: [], active: 0, limit: 2, autoApprove: false });

	useEffect(() => {
		let alive = true;
		let received = false;
		void api.getState().then((next) => {
			if (alive && !received) setBoard(next);
		}).catch(() => {});
		const off = api.onEvent((event) => {
			received = true;
			setBoard((current) => applyTask(current, event));
		});
		return () => {
			alive = false;
			off();
		};
	}, []);

	const approve = useCallback(async (taskId: string) => {
		setBoard(await api.approve(taskId));
	}, []);
	const cancel = useCallback(async (taskId: string) => {
		setBoard(await api.cancel(taskId));
	}, []);
	const setAutoApprove = useCallback(async (enabled: boolean) => { setBoard(await api.setAutoApprove(enabled)); }, []);

	return { tasks: board.tasks.map(toTask), board, approve, cancel, setAutoApprove };
}

function toTask(view: TaskView): Task {
	const status = view.status;
	return {
		detailsDeferred: view.detailsDeferred,
		olderMessagesBefore: view.olderMessagesBefore,
		id: view.id,
		schedule: view.schedule,
		roleId: view.roleId,
		archivedAt: view.archivedAt,
		ended: Boolean(view.ended),
		toolCalls: view.toolCalls,
		gates: view.gates,
		lastExternalAction: view.lastExternalAction,
		title: view.title,
		summary: view.lastReport?.summary ?? view.statusText,
		status,
		createdAt: view.createdAt,
		duration: view.statusText,
		progress: 0,
		tags: [view.mode, ...view.scope.slice(0, 2)],
		messages: view.detailsDeferred ? [] : messagesOf(view),
		approval: view.approval.state,
		mode: view.mode,
		scope: view.scope,
		cwd: view.cwd,
		quotes: view.quotes,
		note: view.note,
		dependsOn: view.dependsOn,
	};
}

/** Task transcripts stay outside the board/cache and are fetched only while the tab is visible. */
export function useTaskDetail(summary: Task, visible: boolean) {
	const [detail, setDetail] = useState<Task>();
	const [cursor, setCursor] = useState<{taskId: string; before: number}>();
	const before = cursor?.taskId === summary.id ? cursor.before : undefined;
	const [error, setError] = useState("");
	const refreshNow = useRef<() => void>(() => {});
	useEffect(() => {
		if ((!summary.detailsDeferred && before === undefined) || !visible) return;
		let alive = true;
		let pending = false;
		let dirty = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const refresh = async () => {
			if (!alive || document.hidden) return;
			if (pending) { dirty = true; return; }
			clearTimeout(timer);
			pending = true;
			dirty = false;
			try {
				const next = await window.rally.tasks.getDetail(summary.id, before);
				if (alive) { setDetail(toTask(next)); setError(""); }
			} catch (reason) {
				if (alive) setError(String(reason));
			} finally {
				pending = false;
				if (alive && dirty) timer = setTimeout(refresh, 100);
			}
		};
		const off = window.rally.tasks.onEvent(event => {
			const affected = event.type === "task" ? event.task.id === summary.id
				: event.board.tasks.some(task => task.id === summary.id);
			if (affected && before === undefined) void refresh();
		});
		const recovered = (event: Event) => { if ((event as CustomEvent<boolean>).detail) void refresh(); };
		refreshNow.current = () => { void refresh(); };
		void refresh();
		window.addEventListener("rally-network", recovered);
		document.addEventListener("visibilitychange", refresh);
		return () => {
			alive = false;
			clearTimeout(timer);
			refreshNow.current = () => {};
			off();
			window.removeEventListener("rally-network", recovered);
			document.removeEventListener("visibilitychange", refresh);
		};
	}, [summary.id, summary.detailsDeferred, visible, before]);
	const loaded = detail?.id === summary.id ? detail : undefined;
	const task = summary.detailsDeferred || before !== undefined ? { ...summary, messages: loaded?.messages ?? [], toolCalls: loaded?.toolCalls, olderMessagesBefore: loaded?.olderMessagesBefore } : summary;
	return {
		task,
		historical: before !== undefined,
		older: () => { if (task.olderMessagesBefore) { setDetail(undefined); setCursor({taskId: summary.id, before: task.olderMessagesBefore}); } },
		latest: () => { setDetail(undefined); setCursor(undefined); },
		loading: Boolean(summary.detailsDeferred && !loaded),
		error,
		reload: () => refreshNow.current(),
	};
}
