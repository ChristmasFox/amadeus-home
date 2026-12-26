FROM python:3.13-alpine

RUN addgroup -S -g 10000 ano && adduser -S -D -H -u 10000 -G ano ano \
    && mkdir -p /app /state /tmp/ingest \
    && chown -R ano:ano /app /state /tmp/ingest
WORKDIR /app
COPY --chown=ano:ano ano_collector.py /app/ano_collector.py
COPY --chown=ano:ano storage.py /app/storage.py
USER 10000:10000
EXPOSE 8443/tcp 8081/tcp
ENTRYPOINT ["python3", "/app/ano_collector.py"]
