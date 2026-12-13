# Factory services on one trusted host

This optional Compose project supplies the services for a host-launched Factory coordinator. It does not launch the app, enroll workers or change the active database. It is designed for one Linux or macOS host with Docker Compose and Node 24+. Keep the default SQLite setup if you do not need these services.

## Prepare and validate

Run from `infra/factory`. The offline check creates and removes a temporary configuration. It only needs the Docker CLI and Compose plugin.

```sh
node verify.mjs
node bootstrap.mjs
docker compose --profile sfu config --quiet
```

The bootstrap generates random credentials under an owner-only `.state` directory. A second invocation reuses the files. It refuses incomplete state. Keep an encrypted backup with your service data. Never publish these files, dump expanded Compose configuration into logs, enable shell tracing when loading them or pass them to workers. Container-mounted secret files must remain readable by service accounts inside the private directory. Docker administrators can inspect service state, including object-store credentials.

## Start and check the infrastructure

```sh
docker compose up -d
docker compose ps -a
docker compose logs init-stream
```

Expect healthy PostgreSQL, Redis and NATS containers, and a completed `init-stream` reporting `FACTORY_JOBS is ready`. A failed stream initialization requires inspection before launching a publisher. The stream retains `factory.jobs.*` for up to seven days or 1 GiB. The application consumes the durable queue independently of this notification stream.

Use the host's loopback addresses. Each tier has a separate bridge network. Docker Engine 29 can [skip published ports on internal-only networks](https://github.com/moby/moby/discussions/53256), so these bridges permit outbound traffic. Restrict egress at the host if needed. No ports bind to public interfaces. The OTLP receiver accepts unauthenticated local metrics. Use a trusted host.

| Host port | Purpose                                                                                               |
| --------- | ----------------------------------------------------------------------------------------------------- |
| 15432     | PostgreSQL database owned by the restricted `factory_queue` role                                      |
| 14222     | Token-authenticated NATS JetStream                                                                    |
| 16379     | Redis presence cache with no persistence                                                              |
| 19000     | [SeaweedFS S3](https://github.com/seaweedfs/seaweedfs/blob/4.57/README.md) bucket `factory-artifacts` |
| 14318     | OTLP HTTP metrics intake at `/v1/metrics`                                                             |
| 13000     | [Grafana](http://127.0.0.1:13000) with the provisioned **Factory queue** dashboard                    |

Log in as `admin` using the private `.state/grafana-admin` file. Prometheus scrapes the [collector's metrics exporter](https://github.com/open-telemetry/opentelemetry-collector-contrib/blob/v0.167.0/exporter/prometheusexporter/README.md) every 15 seconds. Data will appear after the coordinator exports queue metrics.

## Opt in from the coordinator

**Loading all settings opts into PostgreSQL queue cutover at the next coordinator start.** First drain active workers, stop the coordinator and back up its complete state, including SQLite. Use a new empty dedicated database for the first cutover. After migration, removing the database variable will not return the app safely to the previous queue. Back up PostgreSQL and the coordinator state as a pair. Preserve snapshot objects with those backups.

From the trusted launch shell, use the following block only when ready to cut over. Otherwise select the required individual settings in your service manager. Keep the application process on the host because these addresses resolve to its loopback interface.

```sh
set -a
. ./.state/app.env
set +a
```

Launch Factory from that environment. The generated file includes the queue URL, event relay URL and token, Redis URL, S3 JSON and metrics endpoint. Cloud credentials are unnecessary. The object credentials administer this dedicated local store. Avoid sharing it across projects outside this deployment.

## Optional same-host screen sharing

```sh
docker compose --profile sfu up -d
set -a
. ./.state/sfu.env
set +a
```

The coordinator can signal through `http://127.0.0.1:18889`. Nginx validates a bearer token on every WHIP/WHEP request, including deletion, before forwarding to [MediaMTX](https://github.com/bluenviron/mediamtx/blob/v1.22.1/mediamtx.yml) with separate credentials. ICE advertises loopback UDP 18189. This profile is for clients on the same host. Remote clients require an independently secured and reachable media deployment.

## Stop and recover

`docker compose --profile sfu down` removes the containers and networks while retaining named volumes. Avoid `down -v`. The initial PostgreSQL role, Grafana password and bucket settings are provisioned against persisted data. Restore the original private files and volumes together on recovery. Regenerating credentials alone will not rotate the stored passwords. The stack runs one instance of each service and provides no replicated failover.
