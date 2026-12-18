"""Largest frontal face in each frame: faces.py <frame.jpg>... prints a JSON list, per frame [cx, cy, w, h] as
fractions of the frame, or null when no face is found. OpenCV's bundled Haar cascade: CPU only, no download."""
import json
import sys

import cv2

cascade = cv2.CascadeClassifier(cv2.data.haarcascades + 'haarcascade_frontalface_default.xml')
out = []
for f in sys.argv[1:]:
    img = cv2.imread(f, cv2.IMREAD_GRAYSCALE)
    if img is None:
        out.append(None)
        continue
    h, w = img.shape
    faces = cascade.detectMultiScale(cv2.equalizeHist(img), scaleFactor=1.1, minNeighbors=6, minSize=(max(24, w // 20),) * 2)
    if len(faces) == 0:
        out.append(None)
        continue
    x, y, fw, fh = max(faces, key=lambda r: r[2] * r[3])
    out.append([(x + fw / 2) / w, (y + fh / 2) / h, fw / w, fh / h])
print(json.dumps(out))
