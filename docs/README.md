# Anduril docs

Anduril is this repository. The guides below cover the coding-agent control plane inherited from T3 Code, and the software factory built on it. Product setup and the factory overview are in the [repository README](../README.md).

## Using the app

The user guides still use the upstream product's name in many places. They describe the control plane this fork runs.

[Install and sign in](user/install.md) · [Connect a phone or another computer](user/remote-access.md) · [All user guides](user/README.md#documentation-index) · [FAQ](user/faq.md) · [Self-hosting](self-hosting.md)

---

## Software Factory

- [Factory documentation index](./factory/README.md)
- [Team setup](./factory/team-setup.md) · [Visual workflows](./factory/visual-workflows.md) · [Distributed architecture](./factory/distributed-architecture.md)
- [Solo](../deploy/factory/BOM-solo.md) and [team](../deploy/factory/BOM-team.md) bills of materials · [Optional Compose stack](../infra/factory/README.md)

## Working on Anduril

[Development](operations/00_development.md) · [Dev container](operations/01_devcontainer.md) · [Contributing](../CONTRIBUTING.md) · [Documentation policy](../AGENTS.md#documentation)

### Internals

- [Architecture](internals/01_architecture.md) · [Effect](internals/02_effect-services.md) · [Providers](internals/03_providers.md) · [Scripts](internals/17_scripts.md)
- [Auth](internals/04_environment-auth.md) · [Remote](internals/05_remote.md) · [Connect](internals/06_t3-connect.md) · [Updates](internals/07_server-updates.md) · [Analytics](internals/08_product-analytics.md)
- [Connection runtime](internals/09_connection-runtime.md) · [Web](internals/10_web-ui.md) · [Mobile](internals/11_mobile-layout.md) · [Translation](internals/14_i18n.md) · [Client parity](internals/18_client-parity.md)
- [Testing](internals/15_testing.md) · [Performance](internals/16_performance-regressions.md)

### Runbooks

[Connect setup](operations/02_connect-setup.md) · [Release](operations/03_release.md) · [Server diagnostics](operations/04_observability.md) · [Relay diagnostics](operations/05_relay-observability.md)
