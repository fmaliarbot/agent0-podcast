#!/usr/bin/env bash
# Check agent0 deployment in dev EKS. Run after: aws sso login --profile PowerUserNonProd-334500011320

set -e

AWS_PROFILE="${AWS_PROFILE:-PowerUserNonProd-334500011320}"
CLUSTER_NAME="fanatics-dev"
REGION="us-east-2"
NAMESPACE="agent0"

echo "=== Updating kubeconfig ==="
aws eks update-kubeconfig --name "$CLUSTER_NAME" --profile "$AWS_PROFILE" --region "$REGION"
export AWS_PROFILE

echo ""
echo "=== Pods in namespace $NAMESPACE ==="
kubectl get pods -n "$NAMESPACE" -o wide

echo ""
echo "=== Deployments ==="
kubectl get deployments -n "$NAMESPACE"

echo ""
echo "=== Pod status (describe) ==="
for pod in $(kubectl get pods -n "$NAMESPACE" -o name); do
  echo "--- $pod ---"
  kubectl get "$pod" -n "$NAMESPACE" -o wide
  kubectl describe "$pod" -n "$NAMESPACE" | tail -30
  echo ""
done

echo "=== Main agent0 pod - daemon logs (last 80 lines) ==="
kubectl logs -n "$NAMESPACE" deployment/agent0 -c daemon --tail=80 2>/dev/null || echo "(no daemon container or pod not ready)"

echo ""
echo "=== agent0-memory - bootstrap init container logs ==="
kubectl logs -n "$NAMESPACE" deployment/agent0-memory -c bootstrap-memory-repo --tail=80 2>/dev/null || echo "(no bootstrap logs or pod not present)"

echo ""
echo "=== agent0-memory - memory-service logs ==="
kubectl logs -n "$NAMESPACE" deployment/agent0-memory -c memory-service --tail=80 2>/dev/null || echo "(no memory-service logs or pod not present)"
