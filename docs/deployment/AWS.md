# AWS Deployment: auth-service

Production deployment on **Amazon ECS (Fargate)** behind an **Application Load Balancer** with HTTPS,
**Amazon RDS for PostgreSQL**, **AWS Secrets Manager** and **CloudWatch Logs**. A MongoDB variant is in §14.

```
Android app / websites
        │ HTTPS (auth.example.com)
        ▼
Route 53 ──► Application Load Balancer (public subnets, ACM certificate, HTTP→HTTPS redirect)
                    │ :4000 (target group, health check /health/ready)
                    ▼
            ECS Fargate service "auth-service" (private subnets, 2+ tasks, auto scaling)
              │  image: ECR auth-service:<tag>      secrets: Secrets Manager "auth-service/prod"
              │  logs: CloudWatch /ecs/auth-service
              ├──► RDS PostgreSQL 17 (private subnets, TLS verified, Multi-AZ, backups)
              └──► NAT gateway ──► Gmail SMTP (reset emails) · Google Play API (purchase checks) · Google OAuth
```

Estimated time: 60–90 minutes the first time.

---

## 0. Before you start

| Need | Notes |
|------|-------|
| AWS account + IAM user/role with admin rights for the setup | Day-to-day deploys can use a narrower role |
| AWS CLI v2 | `aws --version`; configure with `aws configure` or `aws sso login` |
| Docker Desktop | To build the image (`docker version`) |
| Node.js 22 | For the helper scripts (`npm install` in `auth-service`) |
| A domain | e.g. `auth.example.com`; Route 53 hosted zone or any DNS provider |
| Gmail OAuth values | `GMAIL_USER`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN` ([README](../../README.md#gmail-sending-with-google-cloud-oauth2)) |
| Google Play service-account JSON | For purchase verification ([SUBSCRIPTIONS.md §5.1](../SUBSCRIPTIONS.md)) |

Run the commands in **bash** (macOS, Linux, WSL or Git Bash) from the `auth-service` folder.

> **Git Bash on Windows:** run `export MSYS_NO_PATHCONV=1` first. Otherwise arguments such as
> `/ecs/auth-service` and `/health/ready` are rewritten into Windows paths.

Set the variables used throughout:

```bash
export AWS_REGION=us-east-1
export AWS_DEFAULT_REGION=$AWS_REGION
export ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
export DOMAIN=auth.example.com
echo "Deploying to account $ACCOUNT_ID in $AWS_REGION"
```

---

## 1. Network (VPC)

The tasks and database run in **private subnets**. The tasks reach Gmail and Google APIs through a **NAT gateway**.

**Option A, console (recommended):** VPC → *Create VPC* → **VPC and more**:
name `auth`, 2 Availability Zones, 2 public + 2 private subnets, **NAT gateways: 1 per AZ** (or *In 1 AZ*
to save cost), VPC endpoints: none. Then record the IDs:

```bash
export VPC_ID=$(aws ec2 describe-vpcs --filters Name=tag:Name,Values=auth-vpc --query "Vpcs[0].VpcId" --output text)
aws ec2 describe-subnets --filters Name=vpc-id,Values=$VPC_ID \
  --query "Subnets[].[SubnetId,AvailabilityZone,Tags[?Key=='Name']|[0].Value]" --output table
export PUBLIC_SUBNETS="subnet-aaa subnet-bbb"      # the two *public* subnet IDs from the table
export PRIVATE_SUBNETS="subnet-ccc subnet-ddd"     # the two *private* subnet IDs from the table
```

**Option B:** use an existing VPC with the same layout (public subnets with an internet gateway, private subnets
with a route to a NAT gateway).

### Security groups

```bash
ALB_SG=$(aws ec2 create-security-group --group-name auth-alb --description "auth-service ALB" --vpc-id $VPC_ID --query GroupId --output text)
aws ec2 authorize-security-group-ingress --group-id $ALB_SG --protocol tcp --port 443 --cidr 0.0.0.0/0
aws ec2 authorize-security-group-ingress --group-id $ALB_SG --protocol tcp --port 80  --cidr 0.0.0.0/0

APP_SG=$(aws ec2 create-security-group --group-name auth-app --description "auth-service tasks" --vpc-id $VPC_ID --query GroupId --output text)
aws ec2 authorize-security-group-ingress --group-id $APP_SG --protocol tcp --port 4000 --source-group $ALB_SG

DB_SG=$(aws ec2 create-security-group --group-name auth-db --description "auth-service database" --vpc-id $VPC_ID --query GroupId --output text)
aws ec2 authorize-security-group-ingress --group-id $DB_SG --protocol tcp --port 5432 --source-group $APP_SG

echo "ALB_SG=$ALB_SG APP_SG=$APP_SG DB_SG=$DB_SG"
```

Only the load balancer is reachable from the internet. Tasks accept traffic only from the ALB, and the database only from the tasks.

---

## 2. Database: RDS for PostgreSQL

```bash
aws rds create-db-subnet-group --db-subnet-group-name auth-db \
  --db-subnet-group-description "auth-service database" --subnet-ids $PRIVATE_SUBNETS

# Latest available PostgreSQL 17 minor version in this region
PG_VERSION=$(aws rds describe-db-engine-versions --engine postgres \
  --query "DBEngineVersions[?starts_with(EngineVersion,'17.')].EngineVersion | [-1]" --output text)

# Hex password: no characters that need escaping in a URL
DB_PASSWORD=$(node -e "console.log(require('crypto').randomBytes(24).toString('hex'))")

aws rds create-db-instance \
  --db-instance-identifier auth-pg \
  --engine postgres --engine-version $PG_VERSION \
  --db-instance-class db.t4g.small \
  --allocated-storage 20 --storage-type gp3 --storage-encrypted \
  --master-username auth_admin --master-user-password "$DB_PASSWORD" \
  --db-name auth_service \
  --db-subnet-group-name auth-db --vpc-security-group-ids $DB_SG --no-publicly-accessible \
  --multi-az --backup-retention-period 7 --deletion-protection --copy-tags-to-snapshot

aws rds wait db-instance-available --db-instance-identifier auth-pg    # ~10–20 min
DB_HOST=$(aws rds describe-db-instances --db-instance-identifier auth-pg --query "DBInstances[0].Endpoint.Address" --output text)
export DATABASE_URL="postgres://auth_admin:${DB_PASSWORD}@${DB_HOST}:5432/auth_service"
```

- Remove `--multi-az` for a cheaper single-AZ test environment.
- RDS for PostgreSQL 15+ **requires TLS** (`rds.force_ssl=1`). The service verifies the RDS certificate with
  `PG_SSL=true` plus the RDS CA bundle baked into the image (§4).
- Tables and indexes for every tenant are created automatically when the service first starts.

---

## 3. Secrets: AWS Secrets Manager

### 3.1 Production tenants file

Create a key per client app or website (keep the printed **keys**; they go into the apps):

```bash
npm run tenant:key -- callblocker_android
cp tenants.example.json tenants.prod.json      # edit: real ids, the printed hashes, allowedOrigins for websites
```

The tenants go into the database, not into the secret bundle. You import this file in §6.1.

### 3.2 Admin key (sync-interval API)

```bash
npm run admin:key          # keep the key in your password manager; use the hash below
```

### 3.3 Build and upload the secret bundle

```bash
mkdir -p secrets
cp /path/to/play-service-account.json secrets/play-service-account.json

GOOGLE_CLIENT_SECRET='...' GOOGLE_REFRESH_TOKEN='...' ADMIN_API_KEY_HASHES='<hash from 3.2>' \
npm run secrets:prepare -- --play-service-account secrets/play-service-account.json --out secrets/auth-service-prod.json
```

The script validates the database URL and the service-account key. It generates
`JWT_ACCESS_SECRET` / `RESET_CODE_SECRET` once and reuses them on later runs. `secrets/` is git-ignored.

```bash
SECRET_ARN=$(aws secretsmanager create-secret --name auth-service/prod \
  --description "auth-service production configuration" \
  --secret-string file://secrets/auth-service-prod.json --query ARN --output text)
echo $SECRET_ARN
```

To change it later: `aws secretsmanager put-secret-value --secret-id auth-service/prod --secret-string file://secrets/auth-service-prod.json`.
Running tasks keep old values until they are replaced (§11).

---

## 4. Container image: Amazon ECR

```bash
aws ecr create-repository --repository-name auth-service \
  --image-scanning-configuration scanOnPush=true --image-tag-mutability IMMUTABLE

export REGISTRY=$ACCOUNT_ID.dkr.ecr.$AWS_REGION.amazonaws.com
export TAG=$(date +%Y%m%d-%H%M%S)
aws ecr get-login-password | docker login --username AWS --password-stdin $REGISTRY

# 1) the service image   2) + RDS CA bundle (deploy/aws/Dockerfile.rds)
docker build --platform linux/amd64 -t auth-service:base .
docker build --platform linux/amd64 -f deploy/aws/Dockerfile.rds \
  --build-arg BASE_IMAGE=auth-service:base -t $REGISTRY/auth-service:$TAG .
docker push $REGISTRY/auth-service:$TAG
```

`--platform linux/amd64` matters on Apple-silicon Macs. The task definition runs on X86_64.

---

## 5. IAM role and logs

```bash
aws iam create-role --role-name authServiceTaskExecutionRole \
  --assume-role-policy-document file://deploy/aws/ecs-task-trust-policy.json
aws iam attach-role-policy --role-name authServiceTaskExecutionRole \
  --policy-arn arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy
aws iam put-role-policy --role-name authServiceTaskExecutionRole --policy-name read-auth-service-secret \
  --policy-document "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Action\":\"secretsmanager:GetSecretValue\",\"Resource\":\"$SECRET_ARN\"}]}"

aws logs create-log-group --log-group-name /ecs/auth-service
aws logs put-retention-policy --log-group-name /ecs/auth-service --retention-in-days 30
```

The execution role pulls the image, writes logs and reads only this one secret. The app itself needs no AWS permissions.

---

## 6. Task definition

```bash
cp deploy/aws/env.prod.example.json deploy/aws/env.prod.json
```

Edit `deploy/aws/env.prod.json`, which holds **non-secret** settings only:

| Key | Value |
|-----|-------|
| `GMAIL_USER`, `GOOGLE_CLIENT_ID` | Your Gmail sender and OAuth client id |
| `GOOGLE_PLAY_PACKAGE_NAME` | `com.callblocker.app` |
| `CORS_ORIGINS` | Extra browser origins, comma-separated (tenant origins are added automatically) |
| `TRUST_PROXY` | `1` (the ALB is one proxy hop; needed for correct client IPs and rate limits) |
| `PG_SSL` / `NODE_EXTRA_CA_CERTS` | Keep `true` / `/app/certs/rds-global-bundle.pem` |

```bash
node deploy/aws/render-task-definition.mjs \
  --image $REGISTRY/auth-service:$TAG --secret-arn $SECRET_ARN \
  --secrets-file secrets/auth-service-prod.json --env-file deploy/aws/env.prod.json \
  --account-id $ACCOUNT_ID --region $AWS_REGION

aws ecs register-task-definition --cli-input-json file://deploy/aws/task-definition.rendered.json \
  --query "taskDefinition.taskDefinitionArn" --output text
```

The rendered file references each secret key by ARN (`…:JWT_ACCESS_SECRET::`). Secret values never appear in it.
Default size: 0.5 vCPU and 1 GB per task (Argon2 hashing is CPU-bound; scale out rather than up).

### 6.1 Import the tenants

The service refuses to start without a tenant, so do this **before the first deploy**. RDS is private, so the import runs
as a one-off task inside the VPC (the `auth` cluster is the one created in the ECS service step; create it now if
it doesn't exist: `aws ecs create-cluster --cluster-name auth`):

```bash
TENANTS_B64=$(node -p "require('fs').readFileSync('tenants.prod.json').toString('base64')")
aws ecs run-task --cluster auth --launch-type FARGATE --task-definition auth-service \
  --network-configuration "awsvpcConfiguration={subnets=[$(echo $PRIVATE_SUBNETS | tr ' ' ',')],securityGroups=[$APP_SG],assignPublicIp=DISABLED}" \
  --overrides "{\"containerOverrides\":[{\"name\":\"auth-service\",\"command\":[\"sh\",\"-c\",\"echo $TENANTS_B64 | base64 -d | node dist/cli/import-tenants.js -\"]}]}"
aws logs tail /ecs/auth-service --since 5m      # "Imported into postgres: ..."
```

ECS limits overrides to 8 kB, so split a very large tenants file into several imports.

---

## 7. Load balancer and HTTPS

```bash
ALB_ARN=$(aws elbv2 create-load-balancer --name auth-alb --type application --scheme internet-facing \
  --subnets $PUBLIC_SUBNETS --security-groups $ALB_SG --query "LoadBalancers[0].LoadBalancerArn" --output text)

TG_ARN=$(aws elbv2 create-target-group --name auth-tg --protocol HTTP --port 4000 --vpc-id $VPC_ID \
  --target-type ip --health-check-path /health/ready --health-check-interval-seconds 15 \
  --healthy-threshold-count 2 --unhealthy-threshold-count 3 --matcher HttpCode=200 \
  --query "TargetGroups[0].TargetGroupArn" --output text)
aws elbv2 modify-target-group-attributes --target-group-arn $TG_ARN \
  --attributes Key=deregistration_delay.timeout_seconds,Value=30
```

### TLS certificate (ACM)

```bash
CERT_ARN=$(aws acm request-certificate --domain-name $DOMAIN --validation-method DNS --query CertificateArn --output text)
sleep 10
aws acm describe-certificate --certificate-arn $CERT_ARN \
  --query "Certificate.DomainValidationOptions[0].ResourceRecord" --output table
```

Create that **CNAME** record at your DNS provider (Route 53: *Create records in Route 53* button in the ACM console), then:

```bash
aws acm wait certificate-validated --certificate-arn $CERT_ARN
```

### Listeners

```bash
aws elbv2 create-listener --load-balancer-arn $ALB_ARN --protocol HTTPS --port 443 \
  --certificates CertificateArn=$CERT_ARN --ssl-policy ELBSecurityPolicy-TLS13-1-2-2021-06 \
  --default-actions Type=forward,TargetGroupArn=$TG_ARN

aws elbv2 create-listener --load-balancer-arn $ALB_ARN --protocol HTTP --port 80 \
  --default-actions 'Type=redirect,RedirectConfig={Protocol=HTTPS,Port=443,StatusCode=HTTP_301}'
```

---

## 8. ECS cluster and service

```bash
aws ecs create-cluster --cluster-name auth --settings name=containerInsights,value=enabled

SUBNETS_CSV=$(echo $PRIVATE_SUBNETS | tr ' ' ',')
aws ecs create-service --cluster auth --service-name auth-service \
  --task-definition auth-service --desired-count 2 --launch-type FARGATE \
  --network-configuration "awsvpcConfiguration={subnets=[$SUBNETS_CSV],securityGroups=[$APP_SG],assignPublicIp=DISABLED}" \
  --load-balancers "targetGroupArn=$TG_ARN,containerName=auth-service,containerPort=4000" \
  --health-check-grace-period-seconds 60 \
  --deployment-configuration "deploymentCircuitBreaker={enable=true,rollback=true},maximumPercent=200,minimumHealthyPercent=100"

aws ecs wait services-stable --cluster auth --services auth-service
```

The circuit breaker rolls back automatically if the new tasks never become healthy.

### Auto scaling (2–6 tasks on CPU)

```bash
aws application-autoscaling register-scalable-target --service-namespace ecs \
  --resource-id service/auth/auth-service --scalable-dimension ecs:service:DesiredCount \
  --min-capacity 2 --max-capacity 6
aws application-autoscaling put-scaling-policy --service-namespace ecs \
  --resource-id service/auth/auth-service --scalable-dimension ecs:service:DesiredCount \
  --policy-name cpu-60 --policy-type TargetTrackingScaling \
  --target-tracking-scaling-policy-configuration \
  '{"TargetValue":60,"PredefinedMetricSpecification":{"PredefinedMetricType":"ECSServiceAverageCPUUtilization"},"ScaleOutCooldown":60,"ScaleInCooldown":120}'
```

Keep `max tasks × PG_POOL_MAX` below the database's `max_connections` (about 200 on db.t4g.small).

---

## 9. DNS

```bash
ALB_DNS=$(aws elbv2 describe-load-balancers --load-balancer-arns $ALB_ARN --query "LoadBalancers[0].DNSName" --output text)
ALB_ZONE=$(aws elbv2 describe-load-balancers --load-balancer-arns $ALB_ARN --query "LoadBalancers[0].CanonicalHostedZoneId" --output text)
echo "$DOMAIN → $ALB_DNS"
```

- **Route 53:**
  ```bash
  HOSTED_ZONE_ID=Z0123456789ABC     # your zone
  aws route53 change-resource-record-sets --hosted-zone-id $HOSTED_ZONE_ID --change-batch \
    "{\"Changes\":[{\"Action\":\"UPSERT\",\"ResourceRecordSet\":{\"Name\":\"$DOMAIN\",\"Type\":\"A\",\"AliasTarget\":{\"HostedZoneId\":\"$ALB_ZONE\",\"DNSName\":\"$ALB_DNS\",\"EvaluateTargetHealth\":true}}}]}"
  ```
- **Other DNS providers:** add a `CNAME` from `$DOMAIN` to `$ALB_DNS`.

---

## 10. Verify

```bash
curl -s https://$DOMAIN/health/ready
# {"status":"ok","database":"up","driver":"postgres"}

KEY=tk_callblocker_android_XXXXXXXX   # tenant key from 3.1
curl -s https://$DOMAIN/api/v1/subscriptions/plans -H "X-API-Key: $KEY"
curl -s -X POST https://$DOMAIN/api/v1/auth/register -H "X-API-Key: $KEY" -H 'Content-Type: application/json' \
  -d '{"fullName":"Smoke Test","email":"smoke@yourdomain.com","country":"US","phone":"2125550147","password":"S3cure pass!","confirmPassword":"S3cure pass!"}'
curl -s -X POST https://$DOMAIN/api/v1/auth/forgot-password -H "X-API-Key: $KEY" -H 'Content-Type: application/json' \
  -d '{"email":"smoke@yourdomain.com"}'      # a real email with the code should arrive
```

Logs:
```bash
aws logs tail /ecs/auth-service --follow
```
Look for `PostgreSQL connected`, `tenants ready`, `mail transport ready` and `auth-service listening`.

Set the subscription sync interval (stored in the database):
```bash
curl -s -X PUT https://$DOMAIN/api/v1/admin/subscription-sync-interval \
  -H "X-API-Key: $KEY" -H "X-Admin-Key: adm_XXXX" -H 'Content-Type: application/json' -d '{"value":1,"unit":"hour"}'
```

Point the Android release build at it: `EXPO_PUBLIC_AUTH_API_URL=https://auth.example.com`, `EXPO_PUBLIC_BILLING_MODE=play`.

---

## 11. Deploying updates

```bash
export TAG=$(date +%Y%m%d-%H%M%S)
docker build --platform linux/amd64 -t auth-service:base .
docker build --platform linux/amd64 -f deploy/aws/Dockerfile.rds --build-arg BASE_IMAGE=auth-service:base -t $REGISTRY/auth-service:$TAG .
docker push $REGISTRY/auth-service:$TAG

node deploy/aws/render-task-definition.mjs --image $REGISTRY/auth-service:$TAG --secret-arn $SECRET_ARN \
  --env-file deploy/aws/env.prod.json --account-id $ACCOUNT_ID --region $AWS_REGION
aws ecs register-task-definition --cli-input-json file://deploy/aws/task-definition.rendered.json
aws ecs update-service --cluster auth --service auth-service --task-definition auth-service
aws ecs wait services-stable --cluster auth --services auth-service
```

| Change | Action |
|--------|--------|
| Code | Steps above (rolling update, zero downtime) |
| New or changed tenant | Edit `tenants.prod.json`, import it (§6.1), then `aws ecs update-service --cluster auth --service auth-service --force-new-deployment` |
| Secret value | `npm run secrets:prepare …`, `put-secret-value`, then `aws ecs update-service --cluster auth --service auth-service --force-new-deployment` |
| New secret **key** | Also re-render and register the task definition (it lists the keys) |
| Rollback | `aws ecs update-service --cluster auth --service auth-service --task-definition auth-service:<previous revision>` |

---

## 12. Production checklist

- [ ] `NODE_ENV=production`: startup refuses sandbox payments and non-Gmail mail.
- [ ] HTTPS only (HTTP redirects); TLS 1.2+ policy on the ALB.
- [ ] `TRUST_PROXY=1`, so client IPs and rate limits are correct.
- [ ] RDS: private, encrypted, Multi-AZ, backups 7+ days, deletion protection, TLS verified.
- [ ] Secrets only in Secrets Manager. `secrets/`, `tenants.prod.json` and `deploy/aws/env.prod.json` stay out of git.
- [ ] CloudWatch alarms: ALB `HTTPCode_Target_5XX_Count`, `UnHealthyHostCount`, RDS `CPUUtilization` / `FreeStorageSpace`.
- [ ] Rate limits are kept **per task** (in memory). For a strict global limit, add an **AWS WAF** rate-based rule on the ALB.
- [ ] Test a password-reset email and a Google Play test purchase (license tester) before launch.

---

## 13. Troubleshooting

| Symptom | Cause / fix |
|---------|-------------|
| Tasks stop with `ResourceInitializationError: unable to pull secrets` | Execution role lacks `secretsmanager:GetSecretValue` on `$SECRET_ARN`, or there's no NAT route from the private subnets |
| `CannotPullContainerError` | No NAT/ECR route; wrong image tag; image built for arm64 (use `--platform linux/amd64`) |
| Log: `Invalid environment configuration` | A required variable is missing; the log lists it. Check `env.prod.json` and the secret keys |
| Log: `No tenants in the database` | Import the tenants (§6.1) |
| Log: `self-signed certificate in certificate chain` / `unable to get local issuer certificate` | Image built without `deploy/aws/Dockerfile.rds`, or `NODE_EXTRA_CA_CERTS` is not set |
| Log: `no pg_hba.conf entry … no encryption` | `PG_SSL` is not `true` |
| Log: `ETIMEDOUT` to the database | `DB_SG` doesn't allow 5432 from `APP_SG`; DB in another VPC |
| Target group: unhealthy | `/health/ready` returns 503 when the DB is down; check the logs |
| `mail transport verification failed` | Gmail OAuth values wrong, or refresh token expired (OAuth consent screen still in *Testing*) |
| 401 `Invalid or missing API key` from the app | The key's hash isn't in the database (import it, §6.1), or the tasks weren't restarted after the import |

---

## 14. Using MongoDB instead of PostgreSQL

**Recommended: MongoDB Atlas on AWS** (same region, M10+ dedicated cluster for VPC peering / PrivateLink).

1. Create the Atlas cluster in `$AWS_REGION`. Connect it to the VPC with **PrivateLink** or **VPC peering**
   (simplest alternative: allow-list the NAT gateway's Elastic IP in Atlas).
2. Create a database user with `readWrite` and `dbAdmin` on `auth_service`.
3. Build the secret bundle with `MONGODB_URI` instead of `DATABASE_URL`:
   ```bash
   MONGODB_URI='mongodb+srv://auth:<password>@cluster0.xxxxx.mongodb.net/auth_service?retryWrites=true&w=majority' \
   GOOGLE_CLIENT_SECRET=… GOOGLE_REFRESH_TOKEN=… ADMIN_API_KEY_HASHES=… \
   npm run secrets:prepare -- --play-service-account secrets/play-service-account.json
   ```
   If the bundle already had a `DATABASE_URL`, start with a fresh `--out` file. Otherwise the previous value is
   carried over.
4. In `env.prod.json` set `"DB_DRIVER": "mongodb"` and remove `PG_SSL`, `PG_POOL_MAX` and `NODE_EXTRA_CA_CERTS`.
   Atlas certificates are publicly trusted, so the base image (step 4 without `Dockerfile.rds`) is enough.
5. Skip §2 and the `DB_SG` rule.
6. Tenants can be imported from any machine Atlas allows:
   `DB_DRIVER=mongodb MONGODB_URI='…' npm run tenant:import -- tenants.prod.json`.

> **Amazon DocumentDB** speaks a subset of the MongoDB API and has **not been tested** with this service.
> Prefer Atlas, or run the full test suite against DocumentDB before relying on it.

---

## 15. Tear down (deletes data)

```bash
aws ecs update-service --cluster auth --service auth-service --desired-count 0
aws ecs delete-service --cluster auth --service auth-service --force
aws ecs delete-cluster --cluster auth
aws elbv2 delete-load-balancer --load-balancer-arn $ALB_ARN
sleep 30 && aws elbv2 delete-target-group --target-group-arn $TG_ARN
aws rds modify-db-instance --db-instance-identifier auth-pg --no-deletion-protection --apply-immediately
aws rds delete-db-instance --db-instance-identifier auth-pg --final-db-snapshot-identifier auth-pg-final
aws secretsmanager delete-secret --secret-id auth-service/prod --recovery-window-in-days 7
aws ecr delete-repository --repository-name auth-service --force
aws logs delete-log-group --log-group-name /ecs/auth-service
# then the VPC (VPC console → Delete VPC removes subnets, NAT gateways and security groups)
```
