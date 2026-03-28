# Update Ollama model on S3 

```bash
docker run -d --name ollama -v $(pwd)/ollama-data:/root/.ollama ollama/ollama
docker exec ollama ollama pull llama3.2:3b
docker stop ollama && docker rm ollama
aws s3 sync ollama-data/ s3://ollama-models-320/models/
```
