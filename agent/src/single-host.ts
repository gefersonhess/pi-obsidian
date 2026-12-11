import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const WAIT_MS = 10_000;

/**
 * Makes this process the only host using `dataDir`, stopping an older one first. Two hosts on one database hand out the
 * same ids, and pi-durable then fails the Session. The lock is SQLite's own file lock, which the OS drops when the
 * holder dies, so the pid next to it always names a live host.
 */
export async function claimDataDir(dataDir: string, log: (message: string) => void): Promise<void> {
	const pidFile = join(dataDir, "host.pid");
	const lock = new DatabaseSync(join(dataDir, "host.lock"));
	const tryLock = () => {
		try {
			lock.exec("BEGIN EXCLUSIVE");
			return true;
		} catch {
			return false;
		}
	};
	if (!tryLock()) {
		const pid = Number(await readFile(pidFile, "utf8").catch(() => ""));
		log(`another pi agent helper (pid ${pid || "unknown"}) uses ${dataDir}; stopping it`);
		if (pid) signal(pid, "SIGTERM");
		const deadline = Date.now() + WAIT_MS;
		let killed = false;
		while (!tryLock()) {
			if (Date.now() > deadline) {
				if (!pid || killed) throw new Error(`Another pi agent helper uses ${dataDir} and did not stop`);
				signal(pid, "SIGKILL");
				killed = true;
			}
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
	}
	process.on("exit", () => lock.close());
	await writeFile(pidFile, String(process.pid));
}

function signal(pid: number, name: NodeJS.Signals): void {
	try {
		process.kill(pid, name);
	} catch {}
}
