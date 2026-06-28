#!/bin/bash
echo "Pulling latest code from Git..."
git pull origin main

echo "Rebuilding and restarting API..."
docker compose down
docker compose up -d --build

echo "Deployment complete!"