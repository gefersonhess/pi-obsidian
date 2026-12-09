import { spawn, type ChildProcess } from "node:child_process";

export interface HostProcessOptions {
	command: string;
	args: string[];
	cwd: string;
	env?: NodeJS.ProcessEnv;
}

export type HostRecord = { type: string; [key: string]: unknown };

interface Pending {
	resolve: (data: unknown) => void;
	reject: (error: Error) => void;
}

const SHUTDOWN_GRACE_MS = 3000;

export class HostProcess {
	private readonly child: ChildProcess;
	private readonly pending = new Map<string, Pending>();
	private readonly listeners = new Set<(record: HostRecord) => void>();
	private readonly exited: Promise<void>;
	private nextId = 0;
	private buffer = "";
	private stderr = "";
	private exitError: Error | undefined;

	constructor(options: HostProcessOptions) {
		this.child = spawn(options.command, options.args, {
			cwd: options.cwd,
			env: options.env ?? process.env,
			stdio: ["pipe", "pipe", "pipe"],
		});
		this.child.stdout!.setEncoding("utf8");
		this.child.stdout!.on("data", (chunk: string) => this.read(chunk));
		this.child.stderr!.setEncoding("utf8");
		this.child.stderr!.on("data", (chunk: string) => {
			this.stderr = (this.stderr + chunk).slice(-4000);
		});
		this.exited = new Promise((resolve) => {
			const fail = (error: Error) => {
				this.exitError ??= error;
				for (const pending of this.pending.values()) pending.reject(this.exitError);
				this.pending.clear();
				resolve();
			};
			this.child.on("error", fail);
			this.child.on("exit", (code, signal) =>
				fail(new Error(`pi agent helper exited (${signal ?? `code ${code}`})${this.stderr ? `: ${this.stderr.trim()}` : ""}`)),
			);
		});
	}

	get running(): boolean {
		return this.exitError === undefined;
	}

	async closed(): Promise<Error> {
		await this.exited;
		return this.exitError!;
	}

	onRecord(listener: (record: HostRecord) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	request<T = unknown>(command: HostRecord): Promise<T> {
		if (this.exitError) return Promise.reject(this.exitError);
		const id = `req-${++this.nextId}`;
		return new Promise<T>((resolve, reject) => {
			this.pending.set(id, { resolve: resolve as (data: unknown) => void, reject });
			this.write({ ...command, id });
		});
	}

	write(record: HostRecord): void {
		if (this.exitError) return;
		this.child.stdin!.write(`${JSON.stringify(record)}\n`);
	}

	async close(): Promise<void> {
		if (this.exitError) return;
		this.child.stdin!.end();
		const timer = setTimeout(() => this.child.kill("SIGTERM"), SHUTDOWN_GRACE_MS);
		await this.exited;
		clearTimeout(timer);
	}

	// Records are framed on LF only; JSON strings may contain U+2028/U+2029, which readline would split on.
	private read(chunk: string): void {
		this.buffer += chunk;
		let newline: number;
		while ((newline = this.buffer.indexOf("\n")) !== -1) {
			const line = this.buffer.slice(0, newline).replace(/\r$/, "");
			this.buffer = this.buffer.slice(newline + 1);
			if (line.trim()) this.dispatch(line);
		}
	}

	private dispatch(line: string): void {
		let record: HostRecord;
		try {
			record = JSON.parse(line) as HostRecord;
		} catch {
			return;
		}
		if (record.type === "response" && typeof record.id === "string" && this.pending.has(record.id)) {
			const pending = this.pending.get(record.id)!;
			this.pending.delete(record.id);
			if (record.success) pending.resolve(record.data);
			else pending.reject(new Error(String(record.error ?? `${String(record.command)} failed`)));
			return;
		}
		for (const listener of this.listeners) listener(record);
	}
}
