"""Qwen3 model sidecar for engram + the gateway. Serves a sentence-transformers
CrossEncoder reranker in engram's reranker wire format (tei + jina) and, when
EMBED_MODEL_NAME is set, an OpenAI-compatible embeddings endpoint. Vendored from
upstream engram deploy/reranker (github.com/SteffenHebestreit/engram, v0.5.0) and
extended here with /v1/embeddings.

Qwen3-Reranker is a causal-LM reranker, so TEI's classifier rerank endpoint can't
serve it and LM Studio exposes no /rerank endpoint at all — this sidecar loads it via
sentence-transformers CrossEncoder (proper logit-based yes/no scoring → continuous
relevance). With EMBED_MODEL_NAME set it ALSO serves Qwen3-Embedding-0.6B via a
SentenceTransformer, so engram embeds on the host GPU instead of depending on a remote
LM Studio. Both models share the one container + GPU.

  RERANKER_API_BASE=http://reranker:80
  RERANKER_MODEL=Qwen/Qwen3-Reranker-0.6B
  RERANKER_FORMAT=tei                          # this sidecar speaks both "tei" and "jina"
  EMBEDDING_API_BASE=http://reranker:80/v1     # OpenAI-compatible embeddings
  EMBED_MODEL_NAME=Qwen/Qwen3-Embedding-0.6B

Endpoints:
  POST /rerank  {"query", "texts": [...]}                 -> [{"index", "score"}]            (tei)
  POST /rerank  {"query", "documents": [...], "top_n"?}   -> {"results": [{"index","relevance_score"}]} (jina)
  POST /v1/embeddings (also /embeddings)  {"input": str|[str], "model"?}
        -> {"object":"list","data":[{"embedding","index"}],"model","usage"}                  (OpenAI)

  GET /health  -> 200 once every configured model has loaded and scored a probe input;
                  503 while that check runs, or with the error after it failed

Both models load lazily, on the first /health or the first request that needs them, so the
container starts fast and the healthcheck gates it. MODEL_NAME / EMBED_MODEL_NAME / USE_FP16 /
MAX_LENGTH are env-tunable.

Remote reranking. With REMOTE_RERANK_MODEL set, /rerank loads no model: it asks that model on
an OpenAI-style server (REMOTE_RERANK_URL, its /v1 base; REMOTE_RERANK_KEY as a bearer key),
for example a llama.cpp reranker behind llama-swap, and answers in the same two formats. The
callers' thresholds were tuned on the local model's raw logits, and llama.cpp answers a Qwen3
reranker's score as p(yes), a softmax over its yes/no logits. REMOTE_RERANK_SCORES=probability
(the default) turns each one back into that logit, ln(p / (1 - p)); "logit" passes scores on as
they come. torch is never imported in this mode, so the container holds no GPU memory.
"""

import http.client
import json
import math
import os
import threading
import urllib.parse

from fastapi import FastAPI, HTTPException
from fastapi.responses import JSONResponse
from pydantic import BaseModel

MODEL_NAME = os.environ.get("MODEL_NAME", "Qwen/Qwen3-Reranker-0.6B")
EMBED_MODEL_NAME = os.environ.get("EMBED_MODEL_NAME", "")
EMBED_NORMALIZE = os.environ.get("EMBED_NORMALIZE", "true").lower() == "true"
USE_FP16 = os.environ.get("USE_FP16", "true").lower() == "true"
MAX_LENGTH = int(os.environ.get("MAX_LENGTH", "512"))
REMOTE_MODEL = os.environ.get("REMOTE_RERANK_MODEL", "").strip()
REMOTE_URL = os.environ.get("REMOTE_RERANK_URL", "").strip().rstrip("/")
REMOTE_KEY = os.environ.get("REMOTE_RERANK_KEY", "").strip()
REMOTE_SCORES = os.environ.get("REMOTE_RERANK_SCORES", "probability").strip().lower()
REMOTE_TIMEOUT = float(os.environ.get("REMOTE_RERANK_TIMEOUT", "15"))
# A probability this close to 0 or 1 is float32 rounding; clamping keeps its logit finite
# (about +-16), beyond anything a Qwen3 reranker gives a real pair.
_PROBABILITY_EPSILON = 1e-7

app = FastAPI(title="engram qwen reranker + embedding sidecar")
_model = None
_embed_model = None
# Loads run one at a time. The gateway's first requests arrive as a burst, and each used
# to load its own copy of the model at the same moment. With sentence-transformers 6.1 and
# transformers 5.19 those parallel loads left lm_head on the meta device: every request in
# the burst failed with "Cannot copy out of meta tensor", and so did every later load in
# the process, while /health stayed green. One lock serves both models, so the embedder
# never loads beside the reranker either.
_load_lock = threading.Lock()


def model():
    """Load the CrossEncoder reranker once, on first use (keeps startup cheap)."""
    global _model
    if _model is None:
        with _load_lock:
            if _model is None:
                import torch
                from sentence_transformers import CrossEncoder

                # Named in both cases: transformers 5 otherwise takes the checkpoint's bfloat16,
                # which is slow on a CPU and rounds the scores.
                half = USE_FP16 and torch.cuda.is_available()
                dtype = torch.float16 if half else torch.float32
                _model = CrossEncoder(MODEL_NAME, max_length=MAX_LENGTH, model_kwargs={"dtype": dtype})
    return _model


def embed_model():
    """Load the SentenceTransformer embedder once, on first use."""
    global _embed_model
    if _embed_model is None:
        if not EMBED_MODEL_NAME:
            raise HTTPException(
                status_code=503, detail="embeddings disabled (EMBED_MODEL_NAME unset)"
            )
        with _load_lock:
            if _embed_model is None:
                import torch
                from sentence_transformers import SentenceTransformer

                gpu = torch.cuda.is_available()
                dtype = torch.float16 if gpu and USE_FP16 else torch.float32
                kwargs = {"device": "cuda"} if gpu else {}
                _embed_model = SentenceTransformer(EMBED_MODEL_NAME, model_kwargs={"dtype": dtype}, **kwargs)
    return _embed_model


class RemoteRerankError(Exception):
    """The remote reranker failed or answered something unusable. `status` is what /rerank
    answers: the remote's own 4xx (a request it declined), else 502."""

    def __init__(self, message, status=502):
        super().__init__(message)
        self.status = status


def as_logit(score):
    """The logit a probability came from, ln(p / (1 - p)); a score passed on unchanged when
    the remote answers logits already."""
    if REMOTE_SCORES != "probability":
        return score
    p = min(max(score, _PROBABILITY_EPSILON), 1.0 - _PROBABILITY_EPSILON)
    return math.log(p / (1.0 - p))


# One kept-alive connection per worker thread. A new connection per call, TLS handshake
# included, made each rerank take about 230 ms where the model server answers in about 105.
_connections = threading.local()


def _connection():
    url = urllib.parse.urlsplit(REMOTE_URL)
    connection = getattr(_connections, "current", None)
    if connection is None:
        kind = http.client.HTTPSConnection if url.scheme == "https" else http.client.HTTPConnection
        connection = kind(url.hostname, url.port, timeout=REMOTE_TIMEOUT)
        _connections.current = connection
    return connection, url.path.rstrip("/")


def _post(path_tail, body, headers):
    """POST on this thread's connection, once more on a fresh one when the kept one was closed."""
    for attempt in (1, 2):
        connection, base = _connection()
        try:
            connection.request("POST", f"{base}{path_tail}", body=body, headers=headers)
            response = connection.getresponse()
            return response.status, response.read()
        except (http.client.HTTPException, ConnectionError, OSError) as exc:
            connection.close()
            _connections.current = None
            if attempt == 2 or isinstance(exc, TimeoutError):
                raise
    raise AssertionError("unreachable")


def remote_scores(query, texts):
    """One score per text, in the texts' order, from the remote reranker."""
    if not REMOTE_URL:
        raise RemoteRerankError("REMOTE_RERANK_MODEL is set but REMOTE_RERANK_URL is empty")
    body = json.dumps({"model": REMOTE_MODEL, "query": query, "texts": texts}).encode("utf-8")
    headers = {"Content-Type": "application/json"}
    if REMOTE_KEY:
        headers["Authorization"] = f"Bearer {REMOTE_KEY}"
    try:
        status, raw = _post("/rerank", body, headers)
    except (http.client.HTTPException, OSError) as exc:
        raise RemoteRerankError(f"remote reranker unreachable: {type(exc).__name__}") from None
    if status >= 400:
        raise RemoteRerankError(f"remote reranker answered HTTP {status}", status if status < 500 else 502)
    try:
        payload = json.loads(raw.decode("utf-8"))
    except ValueError:
        raise RemoteRerankError("remote reranker answered no JSON") from None
    rows = payload["results"] if isinstance(payload, dict) and "results" in payload else payload
    scores = [None] * len(texts)
    for row in rows if isinstance(rows, list) else []:
        index = row.get("index") if isinstance(row, dict) else None
        score = row.get("relevance_score", row.get("score")) if isinstance(row, dict) else None
        if isinstance(index, int) and 0 <= index < len(texts) and isinstance(score, (int, float)) and math.isfinite(score):
            scores[index] = as_logit(float(score))
    if any(score is None for score in scores):
        raise RemoteRerankError(f"remote reranker scored {sum(s is not None for s in scores)} of {len(texts)} texts")
    return scores


def score_pairs(query, texts):
    """Relevance of each text to the query, remote when REMOTE_RERANK_MODEL is set."""
    if REMOTE_MODEL:
        return remote_scores(query, texts)
    return [float(s) for s in model().predict([(query, t) for t in texts])]


# Readiness. /health used to answer 200 without touching a model, so a sidecar whose model
# could not load (the meta-tensor failure above) or could not run (no C compiler for
# triton) stayed healthy while every /rerank answered 500. The first /health now starts a
# check in the background that loads each configured model and scores one probe input, and
# /health answers 503 until that check has passed. A pass holds for the life of the process,
# with a remote reranker until a real call shows it gone (_remote_failed).
# A failed check keeps its error for /health to show and runs again on the next probe, so a
# transient failure (the first model download) can still recover.
_ready = False
_check_error = None
_check_thread = None
_check_lock = threading.Lock()


def _check_models():
    """Load every model this sidecar serves and run each once on a probe input. Raises
    when a model cannot load or answers with anything but finite numbers."""
    scores = score_pairs("readiness probe", ["readiness probe"])
    if len(scores) != 1 or not math.isfinite(scores[0]):
        raise RuntimeError(f"reranker scored one pair as {scores!r}")
    if EMBED_MODEL_NAME:
        vecs = embed_model().encode(["readiness probe"], convert_to_numpy=True)
        if len(vecs) != 1 or len(vecs[0]) == 0 or not all(math.isfinite(float(x)) for x in vecs[0]):
            raise RuntimeError("embedder returned no finite vector for one input")


def _run_check():
    global _ready, _check_error
    try:
        _check_models()
    except Exception as exc:  # any failure means not ready; /health shows it
        _check_error = f"{type(exc).__name__}: {exc}"
        return
    _check_error = None
    _ready = True


def _readiness():
    """(ready, last error). Starts the check when none has passed and none is running."""
    global _check_thread
    with _check_lock:
        if not _ready and (_check_thread is None or not _check_thread.is_alive()):
            _check_thread = threading.Thread(target=_run_check, name="readiness", daemon=True)
            _check_thread.start()
    return _ready, _check_error


def _remote_failed(status):
    """Takes the readiness back when the remote reranker is unreachable, broken, refuses the key or
    does not know the model, so the next /health checks it again and says 503 until it scores. Its
    other 4xx answers decline one request and say nothing about the next."""
    global _ready
    if status >= 500 or status in (401, 403, 404):
        with _check_lock:
            _ready = False


class RerankRequest(BaseModel):
    query: str
    # tei callers send `texts`; jina callers send `documents` — accept either
    texts: list[str] | None = None
    documents: list[str] | None = None
    model: str | None = None
    top_n: int | None = None


class EmbeddingRequest(BaseModel):
    # OpenAI embeddings: `input` is a string or an array of strings
    input: str | list[str]
    model: str | None = None


@app.get("/health")
def health():
    ready, error = _readiness()
    body = {
        "status": "ok" if ready else ("error" if error else "loading"),
        "model": REMOTE_MODEL or MODEL_NAME,
        "remote": bool(REMOTE_MODEL),
        "loaded": _model is not None,
        "embed_model": EMBED_MODEL_NAME or None,
        "embed_loaded": _embed_model is not None,
    }
    if ready:
        return body
    if error:
        body["error"] = error
    return JSONResponse(status_code=503, content=body)


@app.post("/rerank")
def rerank(req: RerankRequest):
    """Score each text/document against the query. Returns the **jina** shape
    when called with `documents`, else the **tei** shape — so engram's `tei` and
    `jina` reranker formats both work against this one endpoint."""
    jina = req.documents is not None
    texts = req.documents if jina else (req.texts or [])
    if not texts:
        return {"results": []} if jina else []

    try:
        scores = score_pairs(req.query, texts)
    except RemoteRerankError as exc:
        _remote_failed(exc.status)
        raise HTTPException(status_code=exc.status, detail=str(exc)) from None
    if jina:
        ranked = sorted(
            ({"index": i, "relevance_score": s} for i, s in enumerate(scores)),
            key=lambda r: r["relevance_score"],
            reverse=True,
        )
        if req.top_n:
            ranked = ranked[: req.top_n]
        return {"results": ranked}
    return [{"index": i, "score": s} for i, s in enumerate(scores)]


@app.post("/v1/embeddings")
@app.post("/embeddings")
def embeddings(req: EmbeddingRequest):
    """OpenAI-compatible embeddings over the SentenceTransformer embedder, so engram
    (EMBEDDING_API_BASE=http://reranker:80/v1) embeds on the GPU. The text is encoded
    verbatim — any instruction prefix (engram prepends QUERY_INSTRUCTION to queries
    only) is already applied upstream, so no prompt template is added here."""
    texts = [req.input] if isinstance(req.input, str) else list(req.input)
    vecs = embed_model().encode(
        texts,
        normalize_embeddings=EMBED_NORMALIZE,
        convert_to_numpy=True,
    )
    data = [
        {"object": "embedding", "index": i, "embedding": vec.tolist()}
        for i, vec in enumerate(vecs)
    ]
    return {
        "object": "list",
        "data": data,
        "model": req.model or EMBED_MODEL_NAME,
        "usage": {"prompt_tokens": 0, "total_tokens": 0},
    }
