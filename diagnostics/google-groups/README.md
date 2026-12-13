# One-time Google Groups verification

The GitOps Vault setup grants the diagnostic service account a five-minute token
with read access to the single `platform-google-groups-service-account` value.
The workload holds the JSON credential in memory. It uses the Google service
account directly. Preview billing and the general External Secrets role receive
no access through this test.

Run this job manually from the reviewed `prod` revision after the full API
Gateway Argo sync has applied the Vault role. The directory is outside the
Gateway application's automatic sync so routine reconciliations do not run the
Google test.

```sh
kubectl apply -k diagnostics/google-groups --dry-run=server
kubectl apply -k diagnostics/google-groups
kubectl logs -n k8s-api-gateway job/platform-google-groups-verification --follow
kubectl wait -n k8s-api-gateway --for=condition=complete job/platform-google-groups-verification --timeout=7m
```

The job finds the Workspace customer through a read of the existing preview
group. It then creates a uniquely named empty Google Group, adds the platform
service account as a regular member, verifies the membership, removes it, and
checks that the membership is absent. Cleanup deletes the group only after
verifying this run's marker. The job checks for presence or absence by reading
all pages of the corresponding group or membership list. No existing group's
membership is edited.

A failed job must be inspected before retrying, especially if the disposable
group cleanup was unconfirmed. The job prints the fixture address for recovery.
After capturing the result, remove the diagnostic Kubernetes resources with
`kubectl delete -k diagnostics/google-groups` from the same reviewed revision.
