# GPU speech server (rented GPU)

Moves Whisper (speech-to-text) and Kokoro (text-to-speech) from the Dokploy
server's CPU to a GPU machine, connected privately over Tailscale.

```
Dokploy server (LibreChat) ──Tailscale (private)──▶ GPU server: speaches :8000
```

## 1. GPU server

Needs an NVIDIA GPU (8 GB+ is plenty for speech), Docker, and the NVIDIA
Container Toolkit. Verify:

```bash
docker run --rm --gpus all nvidia/cuda:12.4.1-base-ubuntu22.04 nvidia-smi
```

Join Tailscale and start the speech server:

```bash
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up --hostname gpu-speech
git clone https://github.com/Yourfriendlyamigo/LibreChat-test.git && cd LibreChat-test
git checkout feature/voice-mode
cd deploy/gpu-speech
cp .env.example .env
sed -i "s/^TAILSCALE_IP=.*/TAILSCALE_IP=$(tailscale ip -4)/" .env
sed -i "s/^SPEACHES_API_KEY=.*/SPEACHES_API_KEY=$(openssl rand -hex 24)/" .env
docker compose up -d
docker compose logs -f speaches-pull     # wait for "GPU speech models downloaded and warmed up"
grep SPEACHES_API_KEY .env               # copy this value for step 2
```

## 2. Dokploy server

```bash
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up --hostname dokploy     # same Tailscale account as the GPU server
curl -s http://<GPU_TAILSCALE_IP>:8000/health
```

In Dokploy → Environment add `SPEACHES_API_KEY=<value from step 1>` and save.

## 3. Point LibreChat at the GPU

In `librechat.yaml`, replace `http://speaches:8000` with
`http://<GPU_TAILSCALE_IP>:8000` in both `speech.stt.openai.url` and
`speech.tts.openai.url`. Optionally remove the local `speaches` and
`speaches-pull` services from `docker-compose.dokploy.yml`. Push, redeploy, and
restart the `api` container.

## Rollback

Change the two URLs back to `http://speaches:8000` (local CPU server).
