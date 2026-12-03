FROM python:3.12-slim
WORKDIR /app
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt
COPY server.py ./
ENV GIGAAM_HOST=0.0.0.0
EXPOSE 8083
RUN mkdir -p /hf && chown nobody /hf
ENV HF_HOME=/hf
USER nobody
CMD ["python", "server.py"]
