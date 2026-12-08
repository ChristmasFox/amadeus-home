FROM python:3.11-alpine

RUN addgroup -S -g 10003 alertbridge && adduser -S -D -H -u 10003 -G alertbridge alertbridge \
    && mkdir -p /app \
    && chown -R alertbridge:alertbridge /app
WORKDIR /app
COPY --chown=alertbridge:alertbridge alert_bridge.py /app/alert_bridge.py
USER 10003:10003
EXPOSE 8090/tcp
ENTRYPOINT ["python3", "/app/alert_bridge.py"]
