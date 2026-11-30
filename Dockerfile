FROM oven/bun:1 AS build
WORKDIR /obot
COPY . .
RUN cd contract && bun install
RUN cd app && bun install
RUN cd app/studio && bun install
RUN cd app/studio && bun run build

FROM oven/bun:1
WORKDIR /obot
COPY --from=build /obot /obot
ENV OBOT_HOST=0.0.0.0 \
    OBOT_PORT=8787 \
    OBOT_STUDIO_HOST=0.0.0.0 \
    OBOT_STUDIO_PORT=5174 \
    OBOT_SITE_HOST=0.0.0.0 \
    OBOT_SITE_PORT=5175 \
    OBOT_DB=/data/obot.db \
    OBOT_RUNTIME=completion
VOLUME /data
EXPOSE 8787 5174 5175 8788
CMD ["sh", "app/start.sh"]
