# SafeGrade — Architettura AI Multi-Provider

SafeGrade funziona integralmente anche **senza alcun motore AI** (import deterministico, sessioni SEB, compilatori offline, correzione manuale ed export). Quando desideri l’assistenza AI (generazione verifiche, parsing documenti assistito, correzione domande aperte/codice), puoi scegliere liberamente tra 4 categorie di motori in **Impostazioni → Motori AI**:

1. **API Cloud dirette (chiave salvata nel Portachiavi OS — mai in SQLite):**
   - **Google Gemini API** (Google AI Studio — `gemini-2.5-flash`, `gemini-2.5-pro`)
   - **OpenAI API** (`gpt-4.1-mini`, `gpt-4.1`, `gpt-4o-mini`, `o4-mini`)
   - **Anthropic Claude API** (`claude-sonnet-4-6`, `claude-haiku-4-5`, `claude-opus-4-6`)
2. **Ollama locale on-demand (100% offline, 0 MB RAM a riposo):**
   - Profilo **`safegrade-docente:latest`** configurabile in **1 clic** direttamente dall’app (usa il `Modelfile.safegrade-docente` incorporato nel binario):
     - **Leggero (`gemma4:e4b`)** — consigliato per PC con 8 GB di RAM (`num_ctx 16384`)
     - **Bilanciato (`gemma4:12b`)** — consigliato per PC con 16+ GB di RAM (`num_ctx 32768`)
3. **Endpoint OpenAI-Compatibile (open-source locale o gateway HTTPS):**
   - Preset integrati per **Colibrì (`coli`)** (`http://127.0.0.1:8080/v1`), **LM Studio** (`http://127.0.0.1:1234/v1`), **`llama.cpp`** (`http://127.0.0.1:8080/v1`), **OpenRouter**, **Groq**, **Mistral**, **DeepSeek** o URL personalizzato (con protezione anti-SSRF e blocco redirect).
4. **CLI locali in sandbox rigorosa (zero tool di sistema):**
   - **Antigravity CLI (`agy`)**, **Claude Code (`claude`)**, **OpenAI Codex (`codex`)** e **Gemini CLI (`gemini`)**.
   - In alternativa è sempre disponibile il flusso offline **Pacchetto AI esterno (cartella)** (`ISTRUZIONI_CORREZIONE.md` + `valutazioni.json`).

> **Privacy studenti (`I27`):** durante la correzione automatica, SafeGrade invia ai motori AI esclusivamente la traccia della domanda, i criteri/soluzione della griglia e il testo anonimo della risposta. **Nessun nome, cognome, classe o PIN dello studente lascia mai il database locale.**

---

## 1. Gestione RAM On-Demand per Ollama (0 MB a riposo)

SafeGrade **non richiede** che Ollama resti attivo permanentemente in background:
- Su **macOS** assicurati che il demone permanente Homebrew sia spento (`brew services stop ollama`).
- Quando Ollama è spento, SafeGrade legge l’elenco modelli direttamente dai manifest locali (`~/.ollama/models` su macOS, `%USERPROFILE%\.ollama\models` su Windows) e mostra **Standby (0 MB)** nelle Impostazioni.
- Appena avvii una generazione, importazione AI o correzione con **Ollama locale**, SafeGrade avvia `ollama serve` su `127.0.0.1` (`OLLAMA_KEEP_ALIVE=2m`, Flash Attention, KV cache `q8_0`) e lo **termina automaticamente** alla chiusura dell’app (`Cmd + Q` / chiusura finestra) oppure cliccando **Spegni e libera RAM** in *Impostazioni*.

---

## 2. Configurazione 1-clic (o manuale) di `safegrade-docente`

Il metodo consigliato per ogni docente è il pulsante **Configurazione 1-clic** in **Impostazioni → Motori AI → Locale e Open-Source** (o nella guida iniziale), che scarica il modello scelto (`gemma4:e4b` o `gemma4:12b`) e crea `safegrade-docente:latest` tramite le API locali di Ollama senza aprire il terminale.

In alternativa, da terminale con il repository clonato:

```bash
ollama pull gemma4:12b
ollama create safegrade-docente -f ai/Modelfile.safegrade-docente
ollama list
```

---

## 3. Personalizzazione continua & Fine-Tuning QLoRA (opzionale, Apple Silicon MLX)

Nel breve periodo, SafeGrade migliora subito il riconoscimento dei tuoi documenti usando:
- **Profilo stile docente** in *Impostazioni → Profilo stile docente* (regole del tuo stile + fino a 2 verifiche di esempio *few-shot*).

Quando avrai accumulato **30–50 verifiche reali** create o importate in SafeGrade, puoi addestrare un adapter QLoRA in locale su Apple Silicon:

1. In SafeGrade vai in **Impostazioni → Esporta dataset LoRA** per salvare `safegrade_training.jsonl`.
2. Prepara un ambiente Python con `mlx-lm`:

```bash
python3 -m venv .venv-mlx
source .venv-mlx/bin/activate
pip install -U mlx-lm
```

3. Avvia il training QLoRA (`ai/train_lora_mlx.py` calibrato su 16 GB RAM):

```bash
python3 ai/train_lora_mlx.py \
  --dataset ./safegrade_training.jsonl \
  --output-dir ./ai/lora_out \
  --iters 200 \
  --fuse
```

4. *(Opzionale)* Per importare pesi fusi in Ollama, converti in GGUF con `llama.cpp` e crea un nuovo `Modelfile` con `FROM ./percorso/safegrade-docente.gguf`, poi `ollama create safegrade-docente-ft -f ...`.
