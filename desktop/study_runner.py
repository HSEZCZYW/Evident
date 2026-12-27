"""Run an Evident experiment manifest with isolated attempts and validated resume."""
import argparse
import concurrent.futures
import hashlib
import json
import math
import os
import queue
import re
import shlex
import subprocess
import sys
import uuid
from datetime import datetime, timezone
from pathlib import Path


def canonical(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)


def digest(value):
    return hashlib.sha256(canonical(value).encode("utf-8")).hexdigest()


def file_hash(path):
    with path.open("rb") as stream:
        sha = hashlib.sha256()
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            sha.update(chunk)
        return sha.hexdigest()


def valid_metrics(value):
    return isinstance(value, dict) and bool(value) and all(
        isinstance(name, str) and name.strip() and type(number) in (int, float) and math.isfinite(number)
        for name, number in value.items()
    )


def load_manifest(path, version):
    document = json.loads(path.read_text(encoding="utf-8-sig"))
    study, runs = document.get("study"), document.get("runs")
    if document.get("schema") != 1 or not isinstance(study, dict) or not isinstance(runs, list) or not 1 <= len(runs) <= 5000:
        raise ValueError("Invalid Evident manifest")
    if not isinstance(study.get("id"), str) or not study["id"] or not isinstance(study.get("taskId"), str) or not study["taskId"]:
        raise ValueError("Manifest must identify a study and task")
    if study.get("version") and study["version"] != version:
        raise ValueError("Script SHA-256 differs from the study's verified version")
    dataset_arg = study.get("datasetArgument", "")
    seen = set()
    for row in runs:
        if not isinstance(row, dict) or row.get("taskId") != study["taskId"] or row.get("studyId") != study["id"]:
            raise ValueError("Run belongs to a different task or study")
        if any(not isinstance(row.get(field), str) or not row[field].strip() for field in ("dataset", "method", "seed")):
            raise ValueError("Missing dataset, method, or seed")
        if not re.fullmatch(r"\d{1,9}", row["seed"]) or str(int(row["seed"])) != row["seed"]:
            raise ValueError("Seed must be a nonnegative integer")
        params = row.get("params")
        if not isinstance(params, dict) or len(params) > 100:
            raise ValueError("Invalid script arguments")
        for name, value in params.items():
            if not re.fullmatch(r"[a-zA-Z][\w-]*", name) or name.lower() == "seed" or type(value) not in (str, int, float, bool):
                raise ValueError("Invalid parameter name or value")
            if type(value) is float and not math.isfinite(value):
                raise ValueError("Non-finite parameter")
            if re.fullmatch(r"api[_-]?key|password|secret|authorization|access[_-]?token|private[_-]?key", name, re.I):
                raise ValueError("Credentials must not be stored in a manifest")
            if isinstance(value, str) and re.search(r"\bsk-[\w-]{16,}|\bBearer\s+\S+", value, re.I):
                raise ValueError("Credentials must not be stored in a manifest")
        if dataset_arg and params.get(dataset_arg) != row["dataset"]:
            raise ValueError("Dataset argument disagrees with the dataset label")
        identifier = (row["taskId"], row["dataset"], row["method"], str(int(row["seed"])))
        if identifier in seen:
            raise ValueError("Duplicate task/dataset/method/seed")
        seen.add(identifier)
    return study, runs


def run_key(row, version):
    return digest({"version": version, "run": row})


def command_for(script, row):
    args = [sys.executable, "-u", str(script), "--seed", str(int(row["seed"]))]
    for name, value in row["params"].items():
        args.extend(["--" + name, str(value).lower() if type(value) is bool else str(value)])
    return args


def run_directory(root, key):
    folder = root / key
    if folder.is_symlink():
        raise ValueError("Unexpected symbolic link in output directory")
    return folder


def read_success(folder, key, row, version):
    file = folder / "success.json"
    if file.is_symlink():
        raise ValueError("Unexpected symbolic link in run record")
    if not file.exists():
        return None
    envelope = json.loads(file.read_text(encoding="utf-8"))
    record = envelope.get("record")
    if envelope.get("key") != key or not isinstance(record, dict) or digest(record) != envelope.get("hash"):
        raise ValueError("Invalid saved record; inspect it before resuming")
    if (record.get("version") != version or record.get("params") != row["params"]
            or any(record.get(name) != row[name] for name in ("taskId", "dataset", "method", "seed"))
            or record.get("studyId", row["studyId"]) != row["studyId"]
            or not valid_metrics(record.get("metrics"))):
        raise ValueError("Saved record does not match the effective experiment configuration")
    if "attemptPath" in record and not re.fullmatch(re.escape(key) + r"/attempt-[a-f0-9]{32}", record["attemptPath"]):
        raise ValueError("Saved attempt path does not match the run")
    return {**record, "studyId": row["studyId"]}


def read_metrics(file):
    with file.open("rb") as stream:
        stream.seek(max(0, file.stat().st_size - 1024 * 1024))
        lines = stream.read().decode("utf-8", errors="replace").strip().splitlines()
    if not lines:
        raise ValueError("No metrics JSON in stdout")
    metrics = json.loads(lines[-1])
    if not valid_metrics(metrics):
        raise ValueError("Last stdout line must contain finite numeric metrics")
    return metrics


def execute_run(row, key, root, script, version, timeout, devices, retry_failed):
    folder = run_directory(root, key)
    folder.mkdir(exist_ok=True)
    lock = folder / "running.lock"
    try:
        fd = os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
    except FileExistsError:
        return "locked", row
    os.close(fd)
    attempt = None
    device = None
    try:
        if read_success(folder, key, row, version) is not None:
            return "skipped", row
        if list(folder.glob("attempt-*")) and not retry_failed:
            return "retry-required", row
        if file_hash(script) != version:
            raise ValueError("Script changed before execution")
        attempt = folder / ("attempt-" + uuid.uuid4().hex)
        attempt.mkdir()
        env = os.environ.copy()
        if devices:
            device = devices.get()
            env["CUDA_VISIBLE_DEVICES"] = device
        args = command_for(script, row)
        with (attempt / "stdout.log").open("wb") as stdout, (attempt / "stderr.log").open("wb") as stderr:
            result = subprocess.run(args, cwd=attempt, stdout=stdout, stderr=stderr, env=env, timeout=timeout)
        if result.returncode:
            raise RuntimeError("Script exited with code " + str(result.returncode))
        if file_hash(script) != version:
            raise ValueError("Script changed during execution")
        metrics = read_metrics(attempt / "stdout.log")
        record = {name: row[name] for name in ("taskId", "studyId", "dataset", "method", "seed", "params")}
        record.update(metrics=metrics, version=version, command=shlex.join(args),
                      attemptPath=attempt.relative_to(root).as_posix())
        envelope = {"key": key, "hash": digest(record), "record": record}
        temp = attempt / "success.json"
        temp.write_text(canonical(envelope), encoding="utf-8")
        os.replace(temp, folder / "success.json")
        return "done", row
    except Exception as error:
        if attempt:
            (attempt / "failure.txt").write_text(str(error), encoding="utf-8")
        return "failed", row
    finally:
        if device is not None:
            devices.put(device)
        lock.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", type=Path, required=True)
    parser.add_argument("--script", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--execute", action="store_true", help="Without this flag only preview the plan.")
    parser.add_argument("--workers", type=int, default=1)
    parser.add_argument("--devices", help="Optional comma-separated GPU indexes, one per concurrent worker.")
    parser.add_argument("--limit", type=int, help="Limit new attempts (e.g. 1 for a pilot).")
    parser.add_argument("--retry-failed", action="store_true")
    parser.add_argument("--timeout", type=float, help="Optional timeout for one Python process, in seconds.")
    args = parser.parse_args()
    if not 1 <= args.workers <= 32 or (args.limit is not None and args.limit < 1) or (args.timeout is not None and args.timeout <= 0):
        parser.error("Invalid worker count, limit or timeout")
    device_queue = None
    if args.devices:
        names = [part.strip() for part in args.devices.split(",")]
        if any(not re.fullmatch(r"\d+", name) for name in names) or len(set(names)) != len(names) or len(names) < args.workers:
            parser.error("Specify distinct GPU indexes for at least the requested workers")
        device_queue = queue.Queue()
        for name in names:
            device_queue.put(name)
    script = args.script.resolve(strict=True)
    root = args.output.resolve()
    version = file_hash(script)
    study, runs = load_manifest(args.manifest, version)
    work = [(row, run_key(row, version)) for row in runs]
    # Inspect existing records without modifying the output directory.
    remaining = []
    succeeded = 0
    for row, key in work:
        folder = run_directory(root, key)
        if read_success(folder, key, row, version):
            succeeded += 1
        elif not (folder / "running.lock").exists() and (args.retry_failed or not list(folder.glob("attempt-*"))):
            remaining.append((row, key))
    selected = remaining[: args.limit] if args.limit else remaining
    print(f"{study.get('title', study['id'])}: {len(runs)} planned, {succeeded} verified, {len(selected)} selected")
    if not args.execute:
        for row, _ in selected[:5]:
            print(shlex.join(command_for(script, row)))
        print("Preview only. Confirm the script, output directory and resource limits before using --execute.")
        return 0
    root.mkdir(parents=True, exist_ok=True)
    with concurrent.futures.ThreadPoolExecutor(max_workers=args.workers) as pool:
        futures = [pool.submit(execute_run, row, key, root, script, version, args.timeout, device_queue, args.retry_failed)
                   for row, key in selected]
        for future in concurrent.futures.as_completed(futures):
            status, row = future.result()
            print(status, row["dataset"], row["method"], row["seed"], flush=True)
    records = [record for row, key in work if (record := read_success(run_directory(root, key), key, row, version)) is not None]
    if records:
        stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        export = root / ("results-" + stamp + "-" + uuid.uuid4().hex + ".jsonl")
        temp = export.with_suffix(".tmp")
        stream = temp.open("x", encoding="utf-8")
        try:
            with stream:
                for record in records:
                    stream.write(canonical(record) + "\n")
            os.replace(temp, export)
        finally:
            temp.unlink(missing_ok=True)
        print("Import verified results into the original Evident task:", export)
    print(f"Verified {len(records)} / {len(runs)} runs. Incomplete attempts remain available for inspection.")
    return 0 if len(records) == len(runs) else 2


if __name__ == "__main__":
    # The desktop and CLI read redirected output as UTF-8 on every platform.
    for stream in (sys.stdout, sys.stderr):
        if not stream.isatty():
            stream.reconfigure(encoding="utf-8")
    try:
        sys.exit(main())
    except (OSError, ValueError, TypeError, KeyError) as error:
        print("Error:", error, file=sys.stderr)
        sys.exit(1)
