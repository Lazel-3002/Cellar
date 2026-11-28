"""Cellar's LoRA trainer (Unsloth). Reads a JSON config; prints progress as JSON lines starting with "@@"."""
import json, os, sys, time

cfg = json.load(open(sys.argv[1], encoding="utf-8"))
t0 = time.time()

def emit(**kw):
    print("@@" + json.dumps(kw), flush=True)

emit(event="stage", stage="downloading")
from huggingface_hub import snapshot_download
weights = snapshot_download(cfg["trainRepo"], allow_patterns=["*.json", "*.safetensors", "*.model", "*.txt", "*.jinja", "tokenizer*"])

emit(event="stage", stage="loading")
import unsloth  # noqa: F401  (before transformers, so its patches apply)
from unsloth import FastLanguageModel
from unsloth.chat_templates import train_on_responses_only
import torch
from datasets import load_dataset
from transformers import TrainerCallback
from trl import SFTConfig, SFTTrainer

MAX_LEN = int(cfg.get("maxLength", 2048))
model, tok = FastLanguageModel.from_pretrained(weights, max_seq_length=MAX_LEN, load_in_4bit=True, dtype=None)
emit(event="loaded", seconds=round(time.time() - t0, 1), mem_gb=round(torch.cuda.memory_allocated() / 2**30, 2))

model = FastLanguageModel.get_peft_model(
    model, r=cfg["rank"], lora_alpha=cfg["rank"], lora_dropout=0, bias="none",
    target_modules=["q_proj", "k_proj", "v_proj", "o_proj", "gate_proj", "up_proj", "down_proj"],
    use_gradient_checkpointing="unsloth", random_state=7,
)

# Render with the chat template inside the GGUF: that is what llama.cpp will show the model.
sys.path.insert(0, cfg["ggufPy"])
from gguf import GGUFReader
field = GGUFReader(cfg["templateGguf"]).get_field("tokenizer.chat_template")
if field is not None:
    tok.chat_template = field.contents()

# The template's own markers, found by rendering placeholders:
#   response_part: what the generation prompt adds (Qwen "<|im_start|>assistant\n", Gemma "<start_of_turn>model\n");
#   instruction_part: what opens a user turn; end_of_turn: what closes an answer ("<|im_end|>\n", "<end_of_turn>\n").
U, A = "\x01", "\x02"
asked = [{"role": "user", "content": U}]
with_prompt = tok.apply_chat_template(asked, tokenize=False, add_generation_prompt=True)
without = tok.apply_chat_template(asked, tokenize=False, add_generation_prompt=False)
response_part = with_prompt[len(without):] if with_prompt.startswith(without) else None
opening = without.split(U, 1)[0]
if tok.bos_token and opening.startswith(tok.bos_token):
    opening = opening[len(tok.bos_token):]
instruction_part = opening[opening.rfind("\n", 0, len(opening) - 1) + 1:] or None
answered = tok.apply_chat_template(asked + [{"role": "assistant", "content": A}], tokenize=False)
end_of_turn = answered.split(A, 1)[1] if A in answered else tok.eos_token
# Some templates (Qwen3) put an empty thinking block before a finished answer; the end marker is what follows the text.
end_of_turn = end_of_turn[: len(end_of_turn.rstrip()) + 1] if end_of_turn.strip() else tok.eos_token
emit(event="template", response_part=response_part, instruction_part=instruction_part, end_of_turn=end_of_turn)

def render(r):
    # The generation prompt exactly as llama.cpp builds it, then the answer. Rendering the finished conversation
    # instead lets templates add things the model never sees at inference (Qwen3's empty <think></think>).
    prompt = tok.apply_chat_template(r["messages"][:-1], tokenize=False, add_generation_prompt=True)
    return {"text": prompt + r["messages"][-1]["content"] + end_of_turn}

ds = load_dataset("json", data_files=cfg["data"], split="train").select_columns(["messages"])
ds = ds.map(render, remove_columns=ds.column_names)
evaluate = len(ds) >= 40
split = ds.train_test_split(test_size=0.05, seed=7) if evaluate else {"train": ds, "test": None}

class Progress(TrainerCallback):
    def on_step_end(self, args, state, control, **kw):
        emit(event="step", step=state.global_step, of=state.max_steps, epoch=round(state.epoch or 0, 2),
             peak_gb=round(torch.cuda.max_memory_reserved() / 2**30, 2))
    def on_log(self, args, state, control, logs=None, **kw):
        logs = logs or {}
        emit(event="log", step=state.global_step, loss=logs.get("loss"), eval_loss=logs.get("eval_loss"))

per_device = 4 if MAX_LEN <= 2048 else 2
trainer = SFTTrainer(
    model=model, processing_class=tok, train_dataset=split["train"], eval_dataset=split["test"],
    args=SFTConfig(
        dataset_text_field="text", max_length=MAX_LEN, per_device_train_batch_size=per_device, gradient_accumulation_steps=8 // per_device,
        num_train_epochs=cfg["epochs"], learning_rate=cfg["lr"], lr_scheduler_type="linear", warmup_steps=5, optim="adamw_8bit",
        logging_steps=5, eval_strategy="steps" if evaluate else "no", eval_steps=20, save_strategy="no", output_dir=cfg["out"] + "-work",
        report_to="none", seed=7, dataset_num_proc=1, dataloader_num_workers=0, bf16=torch.cuda.is_bf16_supported(), fp16=not torch.cuda.is_bf16_supported(),
    ),
    callbacks=[Progress()],
)
if response_part and instruction_part:
    # Learn the answers only, not the questions.
    trainer = train_on_responses_only(trainer, instruction_part=instruction_part, response_part=response_part)

emit(event="stage", stage="training")
torch.cuda.reset_peak_memory_stats()
t1 = time.time()
stats = trainer.train()
model.save_pretrained(cfg["out"])
tok.save_pretrained(cfg["out"])
emit(event="done", train_seconds=round(time.time() - t1, 1), peak_gb=round(torch.cuda.max_memory_reserved() / 2**30, 2), final_loss=stats.training_loss)
