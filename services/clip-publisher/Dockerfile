FROM python:3.11-slim

WORKDIR /app

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY clip_publisher.py .

USER nobody
EXPOSE 9102
CMD ["python", "clip_publisher.py"]
