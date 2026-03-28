# =============================================================================
# Stage 1: Build TypeScript application
# =============================================================================
FROM node:22.22.0-bookworm-slim AS builder

WORKDIR /app

COPY package*.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src/ ./src/

RUN npm run build

# =============================================================================
# Stage 2: Runtime image with system tools
# =============================================================================
FROM node:22.22.0-bookworm-slim

# Install system dependencies
RUN apt-get update && apt-get install -y \
    git \
    curl \
    ca-certificates \
    gnupg \
    ruby \
    jq \
    # Erlang build dependencies
    build-essential \
    autoconf \
    m4 \
    libncurses5-dev \
    libwxgtk3.2-dev \
    libwxgtk-webview3.2-dev \
    libgl1-mesa-dev \
    libglu1-mesa-dev \
    libpng-dev \
    libssh-dev \
    unixodbc-dev \
    xsltproc \
    fop \
    libxml2-utils \
    libssl-dev \
    # For mix deps
    default-mysql-client \
    postgresql-client \
    direnv \
    && gem install ejson ejson2env --no-document \
    # Install Docker CLI
    && install -m 0755 -d /etc/apt/keyrings \
    && curl -fsSL https://download.docker.com/linux/debian/gpg | gpg --dearmor -o /etc/apt/keyrings/docker.gpg \
    && chmod a+r /etc/apt/keyrings/docker.gpg \
    && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/debian bookworm stable" > /etc/apt/sources.list.d/docker.list \
    && apt-get update && apt-get install -y docker-ce-cli docker-compose-plugin \
    # Install GitHub CLI
    && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg | gpg --dearmor -o /usr/share/keyrings/githubcli-archive-keyring.gpg \
    && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
    && apt-get update && apt-get install -y gh \
    && rm -rf /var/lib/apt/lists/*

# Install asdf
ENV ASDF_DIR=/root/.asdf
ENV PATH="${ASDF_DIR}/bin:${ASDF_DIR}/shims:${PATH}"
RUN git clone https://github.com/asdf-vm/asdf.git ${ASDF_DIR} --branch v0.14.0

# Install Erlang and Elixir via asdf (matching live-api .tool-versions)
# Install both 1.16.3 and 1.17.3 to support branches with either version
RUN asdf plugin add erlang && \
    asdf plugin add elixir && \
    asdf install erlang 26.2.5.11 && \
    asdf install elixir 1.16.3-otp-26 && \
    asdf install elixir 1.17.3-otp-26 && \
    asdf global erlang 26.2.5.11 && \
    asdf global elixir 1.17.3-otp-26

# Setup Hex and Rebar
RUN mix local.hex --force && mix local.rebar --force

# Install Go via asdf (for back-office-go)
RUN asdf plugin add golang && \
    asdf install golang 1.25.6 && \
    asdf install golang 1.26.0 && \
    asdf global golang 1.26.0

# Install Go tools for back-office-go
RUN go install github.com/golangci/golangci-lint/v2/cmd/golangci-lint@latest && \
    go install -tags 'spanner' github.com/golang-migrate/migrate/v4/cmd/migrate@latest

# Install JDK 17 + Android SDK command-line tools (for fanatics-live-android)
RUN apt-get update && apt-get install -y openjdk-17-jdk-headless unzip wget && \
    rm -rf /var/lib/apt/lists/*
ENV JAVA_HOME=/usr/lib/jvm/java-17-openjdk-amd64
ENV ANDROID_HOME=/opt/android-sdk
ENV PATH="${ANDROID_HOME}/cmdline-tools/latest/bin:${ANDROID_HOME}/platform-tools:${PATH}"
RUN mkdir -p ${ANDROID_HOME}/cmdline-tools && \
    wget -q https://dl.google.com/android/repository/commandlinetools-linux-11076708_latest.zip -O /tmp/cmdline-tools.zip && \
    unzip -q /tmp/cmdline-tools.zip -d ${ANDROID_HOME}/cmdline-tools && \
    mv ${ANDROID_HOME}/cmdline-tools/cmdline-tools ${ANDROID_HOME}/cmdline-tools/latest && \
    rm /tmp/cmdline-tools.zip && \
    yes | sdkmanager --licenses >/dev/null 2>&1 && \
    sdkmanager "platforms;android-36" "build-tools;36.0.0" "platform-tools"

# Install pnpm + Playwright with Chromium (for fanatics-botnet)
RUN npm install -g pnpm ts-node && \
    npx playwright install --with-deps chromium

# Install mise (for umbrella repo toolchain management)
RUN curl https://mise.jdx.dev/install.sh | sh
ENV PATH="/root/.local/bin:${PATH}"

# Configure direnv and bash
RUN echo 'export PATH="/root/.local/bin:/root/.asdf/bin:/root/.asdf/shims:$PATH"' >> /root/.bashrc && \
    echo 'eval "$(direnv hook bash)"' >> /root/.bashrc && \
    echo 'export ELIXIR_ERL_OPTIONS="+fnu"' >> /root/.bashrc && \
    echo 'export GOPATH="/root/go"' >> /root/.bashrc && \
    echo 'export PATH="/root/go/bin:$PATH"' >> /root/.bashrc && \
    echo 'export JAVA_HOME=/usr/lib/jvm/java-17-openjdk-amd64' >> /root/.bashrc && \
    echo 'export ANDROID_HOME=/opt/android-sdk' >> /root/.bashrc && \
    echo 'export PATH="${ANDROID_HOME}/cmdline-tools/latest/bin:${ANDROID_HOME}/platform-tools:$PATH"' >> /root/.bashrc

# Install Claude CLI globally (>=2.1.71 fixes --mcp-config crash with remote servers)
RUN npm install -g @anthropic-ai/claude-code@latest

# Install mcp-remote (stdio proxy for remote MCP servers like Figma)
RUN npm install -g mcp-remote

# Install Algolia CLI
RUN curl -fsSL https://github.com/algolia/cli/releases/download/v1.7.3/algolia_1.7.3_linux_amd64.deb -o /tmp/algolia.deb && \
    dpkg -i /tmp/algolia.deb && \
    rm /tmp/algolia.deb

# Install Codex CLI globally (OpenAI)
RUN npm install -g @openai/codex

# Install bun (for QMD)
RUN curl -fsSL https://bun.sh/install | bash
ENV PATH="/root/.bun/bin:${PATH}"

# Install QMD for memory system semantic search
RUN /root/.bun/bin/bun install -g --trust github:tobi/qmd && \
    printf '#!/bin/sh\nexec /root/.bun/bin/qmd "$@"\n' > /usr/local/bin/qmd && \
    chmod +x /usr/local/bin/qmd

WORKDIR /app

# Copy package files and install production deps only
COPY package*.json ./
RUN npm ci --omit=dev

# Copy built application from builder stage
COPY --from=builder /app/dist/ ./dist/

# Copy templates, config, scripts, and entrypoint
COPY SOUL.md ./
COPY config/ ./config/
COPY templates/ ./templates/
COPY scripts/ ./scripts/
COPY docker-common.sh /docker-common.sh
COPY docker-entrypoint.sh /docker-entrypoint.sh
COPY docker-init.sh /docker-init.sh
RUN mkdir -p /root/.claude /repos && \
    cp ./templates/.claude/settings.json /root/.claude/settings.json && \
    cp ./templates/.claude/mcp.json /root/.claude/mcp.json && \
    ln -s /app/scripts /scripts && \
    chmod +x /docker-common.sh && \
    chmod +x /docker-entrypoint.sh && \
    chmod +x /docker-init.sh && \
    chmod +x ./scripts/memory-search && \
    chmod +x ./scripts/memory-read-raw && \
    chmod +x ./scripts/memory-save

ENV NODE_ENV=production
ENV REPOS_PATH=/repos
ENV CLAUDE_PATH=/usr/local/bin/claude
ENV MCP_CONFIG_PATH=/root/.claude/mcp-runtime.json

ENTRYPOINT ["/docker-entrypoint.sh"]
CMD ["node", "dist/daemon/index.js"]
