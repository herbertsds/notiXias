# Robô do notiXias: navegador sem tela (Camoufox, um Firefox anti-detecção, via Playwright) que abre o X com a SUA sessão
# e roda o userscript para buscar novas de tempos em tempos. Imagem multi-arquitetura (o servidor é aarch64; o Camoufox
# publica binários linux x86_64 e arm64).
# Contexto de build: a raiz do repositório (precisa de userscript/notixias.user.js).
FROM python:3.12-slim-bookworm
# Bibliotecas do Firefox + Xvfb (tela virtual: o modo headless="virtual" do Camoufox é menos detectável que o headless puro)
# + fontes (o X usa emojis e vários alfabetos).
RUN apt-get update && apt-get install -y --no-install-recommends \
        xvfb util-linux ca-certificates \
        libgtk-3-0 libdbus-glib-1-2 libasound2 libx11-xcb1 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 \
        libxcursor1 libxi6 libxtst6 libpci3 libnss3 \
        fonts-liberation fonts-noto-color-emoji fonts-noto-cjk \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /robot
COPY robot/requirements.txt robot/requirements-dev.txt ./
ARG INSTALL_DEV=0
RUN pip install --no-cache-dir -r $([ "$INSTALL_DEV" = "1" ] && echo requirements-dev.txt || echo requirements.txt)
# O navegador vai para um cache acessível a qualquer usuário (o contêiner roda como usuário comum, sem HOME próprio;
# o Camoufox grava a configuração de fontes ali a cada execução, por isso também precisa ser gravável).
ENV XDG_CACHE_HOME=/opt/camoufox-cache
RUN python -m camoufox fetch && chmod -R a+rwX /opt/camoufox-cache
COPY robot/app ./app
COPY robot/tests ./tests
COPY userscript/notixias.user.js ./notixias.user.js
ENV PYTHONUNBUFFERED=1 PYTHONPATH=/robot BUNDLE_PATH=/robot/notixias.user.js DATA_DIR=/data
CMD ["python", "-m", "app.main"]
