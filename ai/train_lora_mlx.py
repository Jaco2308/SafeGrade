#!/usr/bin/env python3
"""
Fine-tuning QLoRA locale per Apple Silicon (16+ GB RAM) con Apple MLX (`mlx-lm`).

Uso consigliato (dopo aver esportato almeno 30-50 verifiche validate da SafeGrade):
  1. Crea un virtualenv dedicato:
       python3 -m venv .venv-mlx
       source .venv-mlx/bin/activate
       pip install -U mlx-lm
  2. Esporta il dataset da SafeGrade -> Impostazioni -> Esporta dataset LoRA (.jsonl)
  3. Avvia il training QLoRA 4-bit:
       python3 ai/train_lora_mlx.py \
         --dataset ./safegrade_training.jsonl \
         --output-dir ./ai/lora_out \
         --iters 200
  4. Fonde l'adapter LoRA nel modello 4-bit (o riesporta per Ollama, vedi ai/README.md).
"""

from __future__ import annotations

import argparse
import json
import random
import subprocess
import sys
from pathlib import Path


DEFAULT_BASE_MODEL = "mlx-community/gemma-4-12b-it-4bit"


def prepare_splits(dataset_path: Path, data_dir: Path, seed: int) -> tuple[int, int]:
    rows: list[dict] = []
    with dataset_path.open("r", encoding="utf-8") as fh:
        for line_no, raw in enumerate(fh, start=1):
            line = raw.strip()
            if not line:
                continue
            item = json.loads(line)
            if "messages" not in item or not isinstance(item["messages"], list):
                raise ValueError(f"Riga {line_no}: campo 'messages' mancante o non valido.")
            rows.append(item)

    if len(rows) < 6:
        raise ValueError(
            f"Servono almeno 6 esempi nel dataset per train/valid (trovati: {len(rows)}). "
            "Consigliato: >= 30 verifiche reali."
        )

    rng = random.Random(seed)
    rng.shuffle(rows)

    valid_count = max(2, int(len(rows) * 0.15))
    valid_rows = rows[:valid_count]
    train_rows = rows[valid_count:]

    data_dir.mkdir(parents=True, exist_ok=True)
    for split_name, split_rows in (("train.jsonl", train_rows), ("valid.jsonl", valid_rows)):
        with (data_dir / split_name).open("w", encoding="utf-8") as out:
            for item in split_rows:
                out.write(json.dumps(item, ensure_ascii=False) + "\n")

    return len(train_rows), len(valid_rows)


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Training QLoRA locale su Apple Silicon (16+ GB RAM) per safegrade-docente."
    )
    parser.add_argument("--dataset", type=Path, required=True, help="File .jsonl esportato da SafeGrade")
    parser.add_argument("--model", default=DEFAULT_BASE_MODEL, help=f"Modello base MLX (default: {DEFAULT_BASE_MODEL})")
    parser.add_argument("--output-dir", type=Path, default=Path("ai/lora_out"), help="Cartella output adapter e split")
    parser.add_argument("--iters", type=int, default=200, help="Numero iterazioni LoRA (default: 200)")
    parser.add_argument("--learning-rate", type=float, default=1e-5, help="Learning rate (default: 1e-5)")
    parser.add_argument("--max-seq-length", type=int, default=4096, help="Lunghezza max sequenza per 16GB RAM")
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--fuse", action="store_true", help="Fonde gli adapter LoRA nel modello finale al termine")
    args = parser.parse_args()

    if not args.dataset.exists():
        print(f"Errore: dataset non trovato: {args.dataset}", file=sys.stderr)
        return 1

    data_dir = args.output_dir / "data"
    adapter_dir = args.output_dir / "adapters"
    fused_dir = args.output_dir / "fused_model"

    train_n, valid_n = prepare_splits(args.dataset, data_dir, args.seed)
    print(f"Dataset pronto: {train_n} esempi train, {valid_n} esempi valid in {data_dir}")

    cmd = [
        sys.executable,
        "-m",
        "mlx_lm",
        "lora",
        "--model",
        args.model,
        "--train",
        "--data",
        str(data_dir),
        "--adapter-path",
        str(adapter_dir),
        "--iters",
        str(args.iters),
        "--batch-size",
        "1",
        "--grad-accumulation-steps",
        "4",
        "--num-layers",
        "8",
        "--learning-rate",
        str(args.learning_rate),
        "--max-seq-length",
        str(args.max_seq_length),
        "--grad-checkpoint",
        "--seed",
        str(args.seed),
    ]

    print("Avvio training MLX QLoRA:", " ".join(cmd))
    res = subprocess.run(cmd, check=False)
    if res.returncode != 0:
        print(
            "\nTraining interrotto. Verifica di aver installato `pip install mlx-lm` nel tuo virtualenv.",
            file=sys.stderr,
        )
        return res.returncode

    if args.fuse:
        fuse_cmd = [
            sys.executable,
            "-m",
            "mlx_lm",
            "fuse",
            "--model",
            args.model,
            "--adapter-path",
            str(adapter_dir),
            "--save-path",
            str(fused_dir),
        ]
        print("Fusione adapter LoRA:", " ".join(fuse_cmd))
        fuse_res = subprocess.run(fuse_cmd, check=False)
        return fuse_res.returncode

    print(f"\nCompletato! Adapter salvati in: {adapter_dir}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
