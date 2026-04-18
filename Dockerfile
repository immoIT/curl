# 1. Use the specified Python version
FROM python:3.11.9-slim

# 2. Install system dependencies
# - aria2: Required for Torrent downloading
# - ffmpeg: Required for YouTube-DLP to merge video/audio
# - libgl1 & libglib2.0-0: Required for OpenCV (cv2) to work
RUN apt-get update && apt-get install -y \
    aria2 \
    ffmpeg \
    libgl1-mesa-glx \
    libglib2.0-0 \
    && rm -rf /var/lib/apt/lists/*

# 3. Set working directory
WORKDIR /app

# 4. Copy and install requirements
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# 5. Copy the application code
COPY . .

# 6. Create the downloads directory
RUN mkdir -p downloads

# 7. Render provides PORT automatically
EXPOSE 10000

# 8. Start Gunicorn with gthread worker (best for free plan)
CMD ["sh", "-c", "gunicorn app:app --worker-class gthread --threads 4 --bind 0.0.0.0:$PORT"]
