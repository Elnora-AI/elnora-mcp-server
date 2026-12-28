# Changelog

All notable changes to the Elnora MCP Server will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/),
and this project adheres to [Semantic Versioning](https://semver.org/).

## [2.0.0](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v1.8.14...mcp-server-v2.0.0) (2026-12-28)


### ⚠ BREAKING CHANGES

* tools for routines, skills, sources, connections, usage and more, and a stricter sign-in ([#479](https://github.com/Elnora-AI/elnora-mcp-server/issues/479))

### Features

* tools for routines, skills, sources, connections, usage and more, and a stricter sign-in ([#479](https://github.com/Elnora-AI/elnora-mcp-server/issues/479)) ([ad6d23e](https://github.com/Elnora-AI/elnora-mcp-server/commit/ad6d23ebfe291e62975cde1ddd932daf503bf039))

## [1.8.14](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v1.8.13...mcp-server-v1.8.14) (2026-12-25)


### Bug Fixes

* **deps:** bump hono from 4.13.18 to 4.13.28 ([#474](https://github.com/Elnora-AI/elnora-mcp-server/issues/474)) ([1d6208d](https://github.com/Elnora-AI/elnora-mcp-server/commit/1d6208dd569b280efcff9748ac1e0966ba5eedc7))
* **docker:** bump base image ([#468](https://github.com/Elnora-AI/elnora-mcp-server/issues/468)) ([40ccf88](https://github.com/Elnora-AI/elnora-mcp-server/commit/40ccf88d6d58a06c897c95fc75df20eb8a72868f))

## [1.8.13](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v1.8.12...mcp-server-v1.8.13) (2026-12-10)


### Bug Fixes

* **docker:** bump base image to node 26.15.0 on alpine ([#456](https://github.com/Elnora-AI/elnora-mcp-server/issues/456)) ([67fd5ac](https://github.com/Elnora-AI/elnora-mcp-server/commit/67fd5ac9089c6e36ea5c0558e27edb463b2d9f34))

## [1.8.12](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v1.8.11...mcp-server-v1.8.12) (2026-12-07)


### Bug Fixes

* **deps:** bump cross-spawn from 7.0.6 to 7.1.2 ([#448](https://github.com/Elnora-AI/elnora-mcp-server/issues/448)) ([e372057](https://github.com/Elnora-AI/elnora-mcp-server/commit/e37205767e4711fdbc66f3dd713e9e2c035a2d00))
* **docker:** bump base image ([#440](https://github.com/Elnora-AI/elnora-mcp-server/issues/440)) ([4fc483f](https://github.com/Elnora-AI/elnora-mcp-server/commit/4fc483f2dbb293d02fe7bbddbed62081ce4c76d2))
* **docker:** bump base image ([#452](https://github.com/Elnora-AI/elnora-mcp-server/issues/452)) ([69c19e5](https://github.com/Elnora-AI/elnora-mcp-server/commit/69c19e5482b425a37ec39cc47b1586cd199e3532))

## [1.8.11](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v1.8.10...mcp-server-v1.8.11) (2026-11-23)


### Bug Fixes

* **docker:** bump base image ([#438](https://github.com/Elnora-AI/elnora-mcp-server/issues/438)) ([2ffccf8](https://github.com/Elnora-AI/elnora-mcp-server/commit/2ffccf89e89619e01787dc7e6798e95e25dd95b5))

## [1.8.10](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v1.8.9...mcp-server-v1.8.10) (2026-11-15)


### Bug Fixes

* **deps:** bump hono from 4.13.13 to 4.13.18 ([#435](https://github.com/Elnora-AI/elnora-mcp-server/issues/435)) ([e936d1e](https://github.com/Elnora-AI/elnora-mcp-server/commit/e936d1e93534bd27d4a4f37298e292eb18d9895c))

## [1.8.9](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v1.8.8...mcp-server-v1.8.9) (2026-11-13)


### Bug Fixes

* **docker:** bump base image ([#426](https://github.com/Elnora-AI/elnora-mcp-server/issues/426)) ([eb4872e](https://github.com/Elnora-AI/elnora-mcp-server/commit/eb4872ef7883ecd45c3f72790bf6030f62703ac7))

## [1.8.8](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v1.8.7...mcp-server-v1.8.8) (2026-11-03)


### Bug Fixes

* **deps:** bump follow-redirects from 1.16.1 to 1.16.2 ([#418](https://github.com/Elnora-AI/elnora-mcp-server/issues/418)) ([d27d5c7](https://github.com/Elnora-AI/elnora-mcp-server/commit/d27d5c75340620efd17f2b3d76de80bb7b2e3e47))

## [1.8.7](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v1.8.6...mcp-server-v1.8.7) (2026-10-31)


### Bug Fixes

* **auth:** end the session on any refused grant, and on a refused sign-in code ([#415](https://github.com/Elnora-AI/elnora-mcp-server/issues/415)) ([74ead8d](https://github.com/Elnora-AI/elnora-mcp-server/commit/74ead8d89bbb23edf7973ab7b2e64e6b8efb8bb9))

## [1.8.6](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v1.8.5...mcp-server-v1.8.6) (2026-10-30)


### Bug Fixes

* **auth:** end the session when the user no longer has access to the organization ([#410](https://github.com/Elnora-AI/elnora-mcp-server/issues/410)) ([24154b7](https://github.com/Elnora-AI/elnora-mcp-server/commit/24154b73fc9b965b1ec711f4fd1e50ef0713b6f8))
* **deps:** bump @hono/node-server from 2.0.12 to 2.1.5 ([#413](https://github.com/Elnora-AI/elnora-mcp-server/issues/413)) ([0e7cfe9](https://github.com/Elnora-AI/elnora-mcp-server/commit/0e7cfe9ce4f860d626679bdd7d6348f263ede557))

## [1.8.5](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v1.8.4...mcp-server-v1.8.5) (2026-10-29)


### Bug Fixes

* **auth:** keep OAuth sessions signed in across token refreshes ([#407](https://github.com/Elnora-AI/elnora-mcp-server/issues/407)) ([99c0f9e](https://github.com/Elnora-AI/elnora-mcp-server/commit/99c0f9e571e9d68b3c9b2255560c35836dfe72fc))

## [1.8.4](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v1.8.3...mcp-server-v1.8.4) (2026-10-24)


### Bug Fixes

* **deps:** bump body-parser to 2.4.0 and fast-uri to 4.2.3 ([#405](https://github.com/Elnora-AI/elnora-mcp-server/issues/405)) ([6df415e](https://github.com/Elnora-AI/elnora-mcp-server/commit/6df415ebeb51a258bdd2bcea23d7c833152b0616))

## [1.8.3](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v1.8.2...mcp-server-v1.8.3) (2026-10-23)


### Bug Fixes

* **docker:** bump base image to node 26.12.1 ([#403](https://github.com/Elnora-AI/elnora-mcp-server/issues/403)) ([c3926a7](https://github.com/Elnora-AI/elnora-mcp-server/commit/c3926a7658842cce54efcb9ea5047714ce096a07))
* harden outbound redirect handling and IPv6 rate limiting ([#401](https://github.com/Elnora-AI/elnora-mcp-server/issues/401)) ([55b44e8](https://github.com/Elnora-AI/elnora-mcp-server/commit/55b44e8a5d4a29aace92b8b693aa46cb2aa13370))

## [1.8.2](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v1.8.1...mcp-server-v1.8.2) (2026-10-23)


### Bug Fixes

* **deps:** bump hono from 4.13.7 to 4.13.13 ([#394](https://github.com/Elnora-AI/elnora-mcp-server/issues/394)) ([ec4bb1b](https://github.com/Elnora-AI/elnora-mcp-server/commit/ec4bb1b4065365b99f6782f0a727c674b0de6aef))

## [1.8.1](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v1.8.0...mcp-server-v1.8.1) (2026-10-14)


### Bug Fixes

* **auth:** drop projects:read from the hosted consent allowlist ([#383](https://github.com/Elnora-AI/elnora-mcp-server/issues/383)) ([5c70f5f](https://github.com/Elnora-AI/elnora-mcp-server/commit/5c70f5fb6d7801e56da04d0c2ee563fb4cdb521f))

## [1.8.0](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v1.7.14...mcp-server-v1.8.0) (2026-10-14)


### Features

* **auth:** add MCP-server consent screen for hosted OAuth clients ([#381](https://github.com/Elnora-AI/elnora-mcp-server/issues/381)) ([8735e87](https://github.com/Elnora-AI/elnora-mcp-server/commit/8735e8719a8504ea260ffb05f36764356534ec10))

## [1.7.14](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v1.7.13...mcp-server-v1.7.14) (2026-10-08)


### Bug Fixes

* **auth:** bind the authorization request to the initiating user agent ([#375](https://github.com/Elnora-AI/elnora-mcp-server/issues/375)) ([82f9aae](https://github.com/Elnora-AI/elnora-mcp-server/commit/82f9aae62f8fa33be7545d52facfe3db262c16ea))
* **deps:** bump 2 dependencies ([#374](https://github.com/Elnora-AI/elnora-mcp-server/issues/374)) ([01b75fd](https://github.com/Elnora-AI/elnora-mcp-server/commit/01b75fdc210fc5ad9c382d2c64c955db59fd8a7a))

## [1.7.13](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v1.7.12...mcp-server-v1.7.13) (2026-10-01)


### Bug Fixes

* **deps:** bump fast-uri from 4.1.4 to 4.2.1 ([#364](https://github.com/Elnora-AI/elnora-mcp-server/issues/364)) ([d51657f](https://github.com/Elnora-AI/elnora-mcp-server/commit/d51657f7a731ac32be929a029b3f9d5d46e1b9f7))

## [1.7.12](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v1.7.11...mcp-server-v1.7.12) (2026-09-30)


### Bug Fixes

* **deps:** bump ip-address from 10.4.0 to 10.7.2 ([#360](https://github.com/Elnora-AI/elnora-mcp-server/issues/360)) ([4dab413](https://github.com/Elnora-AI/elnora-mcp-server/commit/4dab413fcceaf2059c21e91215d4547c0607ab0b))

## [1.7.11](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v1.7.10...mcp-server-v1.7.11) (2026-09-22)


### Bug Fixes

* **auth:** enforce loopback-only redirect URIs at authorization, not just registration ([#353](https://github.com/Elnora-AI/elnora-mcp-server/issues/353)) ([424ccae](https://github.com/Elnora-AI/elnora-mcp-server/commit/424ccae2b4574a8837865b465ace6825bce1164c))

## [1.7.10](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v1.7.9...mcp-server-v1.7.10) (2026-09-22)


### Bug Fixes

* **auth:** restrict Dynamic Client Registration to loopback redirect URIs ([#351](https://github.com/Elnora-AI/elnora-mcp-server/issues/351)) ([b5a0db3](https://github.com/Elnora-AI/elnora-mcp-server/commit/b5a0db3f87490458e3051eb18e7d7abd80b63034))

## [1.7.9](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v1.7.8...mcp-server-v1.7.9) (2026-09-16)


### Bug Fixes

* **docker:** bump base image ([#344](https://github.com/Elnora-AI/elnora-mcp-server/issues/344)) ([fe12288](https://github.com/Elnora-AI/elnora-mcp-server/commit/fe12288ec7538dfe66ac9973f80abd2c467518da))

## [1.7.8](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v1.7.7...mcp-server-v1.7.8) (2026-09-10)


### Bug Fixes

* **deps:** bump hono from 4.13.3 to 4.13.5 ([#339](https://github.com/Elnora-AI/elnora-mcp-server/issues/339)) ([21c9cb1](https://github.com/Elnora-AI/elnora-mcp-server/commit/21c9cb19e6a3f6ca35cee507029dfa80a2831a47))
* **docker:** bump base image to node 26.8.2 ([#341](https://github.com/Elnora-AI/elnora-mcp-server/issues/341)) ([7720436](https://github.com/Elnora-AI/elnora-mcp-server/commit/77204362d762fc692f3e5e1e4a825146bc16a6cb))

## [1.7.7](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v1.7.6...mcp-server-v1.7.7) (2026-09-03)


### Bug Fixes

* **deps:** bump 2 dependencies ([#329](https://github.com/Elnora-AI/elnora-mcp-server/issues/329)) ([b5b2be8](https://github.com/Elnora-AI/elnora-mcp-server/commit/b5b2be80cd81e73393996da3fc3f4a0c3afd0fe5))

## [1.7.6](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v1.7.5...mcp-server-v1.7.6) (2026-09-02)


### Bug Fixes

* **docker:** bump base image ([#322](https://github.com/Elnora-AI/elnora-mcp-server/issues/322)) ([856354a](https://github.com/Elnora-AI/elnora-mcp-server/commit/856354a516e5af8e51cc08d5114c3af014b6c75e))

## [1.7.5](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v1.7.4...mcp-server-v1.7.5) (2026-08-27)


### Bug Fixes

* **tools:** stop calling retired /projects routes from the list tools ([#320](https://github.com/Elnora-AI/elnora-mcp-server/issues/320)) ([83e1dda](https://github.com/Elnora-AI/elnora-mcp-server/commit/83e1ddaa1e8a1c0e3aa05d2e3ec4a3e3a8974808))

## [1.7.4](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v1.7.3...mcp-server-v1.7.4) (2026-08-24)


### Bug Fixes

* **deps:** bump 2 dependencies ([#315](https://github.com/Elnora-AI/elnora-mcp-server/issues/315)) ([04fe49e](https://github.com/Elnora-AI/elnora-mcp-server/commit/04fe49e30307572b5acbbe39345f180470f225df))

## [1.7.3](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v1.7.2...mcp-server-v1.7.3) (2026-08-19)


### Bug Fixes

* **deps:** bump 2 dependencies ([#302](https://github.com/Elnora-AI/elnora-mcp-server/issues/302)) ([ef16f41](https://github.com/Elnora-AI/elnora-mcp-server/commit/ef16f414b51b63126d30e73215d0400e211512f7))

## [1.7.2](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v1.7.1...mcp-server-v1.7.2) (2026-07-26)


### Bug Fixes

* **deps:** bump @hono/node-server from 1.19.13 to 2.0.12 ([#294](https://github.com/Elnora-AI/elnora-mcp-server/issues/294)) ([bf9d470](https://github.com/Elnora-AI/elnora-mcp-server/commit/bf9d470c78a0d742f467fae81c164b2e06381c8f))

## [1.7.1](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v1.7.0...mcp-server-v1.7.1) (2026-07-25)


### Bug Fixes

* **deps:** bump 2 dependencies ([#292](https://github.com/Elnora-AI/elnora-mcp-server/issues/292)) ([b3d4d73](https://github.com/Elnora-AI/elnora-mcp-server/commit/b3d4d739561ffb20f0bf8c043eb4b1c6c991baa0))
* **deps:** bump body-parser from 2.2.2 to 2.3.0 ([#288](https://github.com/Elnora-AI/elnora-mcp-server/issues/288)) ([342568c](https://github.com/Elnora-AI/elnora-mcp-server/commit/342568cfddb9d731678bf888cfa1e79f9de39c06))

## [1.7.0](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v1.6.2...mcp-server-v1.7.0) (2026-07-18)


### Features

* deprecate the project tools; Knowledge Base folder listing unchanged ([#283](https://github.com/Elnora-AI/elnora-mcp-server/issues/283)) ([0becf1b](https://github.com/Elnora-AI/elnora-mcp-server/commit/0becf1beff3f3e5deaabffb5e67524b2c8af49a5))

## [1.6.2](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v1.6.1...mcp-server-v1.6.2) (2026-07-15)


### Bug Fixes

* **formatter:** empty compact result becomes undefined instead of valid JSON ([#278](https://github.com/Elnora-AI/elnora-mcp-server/issues/278)) ([ce3c672](https://github.com/Elnora-AI/elnora-mcp-server/commit/ce3c6729af13ba8bea886bffb91da9e4f728a7b8))

## [1.6.1](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v1.6.0...mcp-server-v1.6.1) (2026-07-14)


### Bug Fixes

* **auth:** accept an Elnora API key sent as an Authorization: Bearer token ([#275](https://github.com/Elnora-AI/elnora-mcp-server/issues/275)) ([694003c](https://github.com/Elnora-AI/elnora-mcp-server/commit/694003c43a7650c032296512b728a67e1cc37034))

## [1.6.0](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v1.5.0...mcp-server-v1.6.0) (2026-07-14)


### Features

* KB folder-mutation repoint + review queue, auto-tidy & task-lifecycle tools ([#273](https://github.com/Elnora-AI/elnora-mcp-server/issues/273)) ([ab53b75](https://github.com/Elnora-AI/elnora-mcp-server/commit/ab53b7589c977df9382e70a4de8f11e76b7b13cd))

## [1.5.0](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v1.4.0...mcp-server-v1.5.0) (2026-07-14)


### Features

* **sharing:** file & folder sharing, file move, and member directory tools ([#269](https://github.com/Elnora-AI/elnora-mcp-server/issues/269)) ([cbc3e2d](https://github.com/Elnora-AI/elnora-mcp-server/commit/cbc3e2dbf294c0084560a28ec61fdd1da5814b68))

## [1.4.0](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v1.3.1...mcp-server-v1.4.0) (2026-07-13)


### Features

* **folders:** add Knowledge Base folder read tools ([#262](https://github.com/Elnora-AI/elnora-mcp-server/issues/262)) ([4dce46d](https://github.com/Elnora-AI/elnora-mcp-server/commit/4dce46d72c2042b3839118f0b4f15d52cc481f26))


### Bug Fixes

* **docker:** bump base image ([#267](https://github.com/Elnora-AI/elnora-mcp-server/issues/267)) ([adc5f1c](https://github.com/Elnora-AI/elnora-mcp-server/commit/adc5f1cf0cf185f443898bb0f0305bac410ba09a))

## [1.3.1](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v1.3.0...mcp-server-v1.3.1) (2026-07-09)


### Bug Fixes

* correct wrong API routes and verb in account/orgs tools ([#259](https://github.com/Elnora-AI/elnora-mcp-server/issues/259)) ([2f53cea](https://github.com/Elnora-AI/elnora-mcp-server/commit/2f53cea940e9ca44da20506fa64cd37719cc0139))
* **docs:** exclude staff-only tools from the public MCP catalog ([#260](https://github.com/Elnora-AI/elnora-mcp-server/issues/260)) ([1f45a0d](https://github.com/Elnora-AI/elnora-mcp-server/commit/1f45a0db903d1cf3b16868d01778eb7962477ade))

## [1.3.0](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v1.2.0...mcp-server-v1.3.0) (2026-07-09)


### Features

* MCP catalog generator for docs.elnora.ai ([#251](https://github.com/Elnora-AI/elnora-mcp-server/issues/251)) ([720987d](https://github.com/Elnora-AI/elnora-mcp-server/commit/720987d23c7a2caeac79e1efe1374c3a22138f28))

## [1.2.0](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v1.1.8...mcp-server-v1.2.0) (2026-07-09)


### Features

* make project optional on task/file create, list, upload, fork tools ([#256](https://github.com/Elnora-AI/elnora-mcp-server/issues/256)) ([9be581c](https://github.com/Elnora-AI/elnora-mcp-server/commit/9be581cd13beddeedfe2ebacb4c8ee16e12721b4))

## [1.1.8](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v1.1.7...mcp-server-v1.1.8) (2026-06-21)


### Bug Fixes

* **docker:** bump base image ([#245](https://github.com/Elnora-AI/elnora-mcp-server/issues/245)) ([65e8db3](https://github.com/Elnora-AI/elnora-mcp-server/commit/65e8db363573a47262a8ea275a7f1ab6d01f82e8))
* **docker:** bump base image ([#247](https://github.com/Elnora-AI/elnora-mcp-server/issues/247)) ([f011712](https://github.com/Elnora-AI/elnora-mcp-server/commit/f0117123537c23bd14c8d536adc7546c6a80f6fc))

## [1.1.7](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v1.1.6...mcp-server-v1.1.7) (2026-06-19)


### Bug Fixes

* pin mcp-server ECS deploys to image digest ([#239](https://github.com/Elnora-AI/elnora-mcp-server/issues/239)) ([45511ab](https://github.com/Elnora-AI/elnora-mcp-server/commit/45511ab991d4bd22058dd5f3bd4567a210f32c94))

## [1.1.6](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v1.1.5...mcp-server-v1.1.6) (2026-06-17)


### Bug Fixes

* **deps:** bump hono from 4.12.21 to 4.12.25 ([#237](https://github.com/Elnora-AI/elnora-mcp-server/issues/237)) ([605ee76](https://github.com/Elnora-AI/elnora-mcp-server/commit/605ee764acf45f254d3b1d2bd4472a913d078abb))

## [1.1.5](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v1.1.4...mcp-server-v1.1.5) (2026-06-16)


### Bug Fixes

* **deps:** bump form-data from 4.0.5 to 4.0.6 ([#234](https://github.com/Elnora-AI/elnora-mcp-server/issues/234)) ([fb6f156](https://github.com/Elnora-AI/elnora-mcp-server/commit/fb6f1560291fb1138dcd0a636185c7b8b22dc5d5))

## [1.1.4](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v1.1.3...mcp-server-v1.1.4) (2026-06-16)


### Bug Fixes

* **docker:** bump base image ([#229](https://github.com/Elnora-AI/elnora-mcp-server/issues/229)) ([0a6e150](https://github.com/Elnora-AI/elnora-mcp-server/commit/0a6e150e08f67c36cc51661e982231ece0e42692))

## [1.1.3](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v1.1.2...mcp-server-v1.1.3) (2026-06-05)


### Bug Fixes

* **deps:** bump hono from 4.12.18 to 4.12.21 ([#221](https://github.com/Elnora-AI/elnora-mcp-server/issues/221)) ([0fef592](https://github.com/Elnora-AI/elnora-mcp-server/commit/0fef592f1e716160683cef875fe28d87f27f232f))

## [1.1.2](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v1.1.1...mcp-server-v1.1.2) (2026-05-25)


### Bug Fixes

* **deps:** bump qs from 6.15.0 to 6.15.2 ([#213](https://github.com/Elnora-AI/elnora-mcp-server/issues/213)) ([cc98734](https://github.com/Elnora-AI/elnora-mcp-server/commit/cc987341d92f9ca7f70f6250435b2857b0824b13))

## [1.1.1](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v1.1.0...mcp-server-v1.1.1) (2026-05-19)


### Bug Fixes

* **orgs:** use stripeCustomerId in set-stripe wire payload ([#207](https://github.com/Elnora-AI/elnora-mcp-server/issues/207)) ([6b2f7c6](https://github.com/Elnora-AI/elnora-mcp-server/commit/6b2f7c635a3487dcea7ad75159cd3e3dc9eee365))

## [1.1.0](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v1.0.5...mcp-server-v1.1.0) (2026-05-15)


### Features

* add periodic heartbeat log task ([#204](https://github.com/Elnora-AI/elnora-mcp-server/issues/204)) ([5f3744f](https://github.com/Elnora-AI/elnora-mcp-server/commit/5f3744fe9fe8f96438ddb4287dbe19ab8d1b377d))

## [1.0.5](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v1.0.4...mcp-server-v1.0.5) (2026-05-12)


### Bug Fixes

* **deps:** bump 2 dependencies ([#196](https://github.com/Elnora-AI/elnora-mcp-server/issues/196)) ([1393f88](https://github.com/Elnora-AI/elnora-mcp-server/commit/1393f8838e95b6b48286ff3d5d5b45f718030e6b))
* **deps:** bump hono from 4.12.14 to 4.12.16 ([#192](https://github.com/Elnora-AI/elnora-mcp-server/issues/192)) ([05457ce](https://github.com/Elnora-AI/elnora-mcp-server/commit/05457ce74b95ac0494b3ef48c7f476db6ef31dad))

## [1.0.4](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v1.0.3...mcp-server-v1.0.4) (2026-05-06)


### Bug Fixes

* **docker:** bump base to debian 13 + refresh deps ([#188](https://github.com/Elnora-AI/elnora-mcp-server/issues/188)) ([99b0d4a](https://github.com/Elnora-AI/elnora-mcp-server/commit/99b0d4ad6a72574e26743f50f5ecce80af551c41))

## [1.0.3](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v1.0.2...mcp-server-v1.0.3) (2026-04-28)


### Bug Fixes

* **docker:** publish openssl upgrade ([#184](https://github.com/Elnora-AI/elnora-mcp-server/issues/184)) ([3afe478](https://github.com/Elnora-AI/elnora-mcp-server/commit/3afe4782e1953d50246d656466728143384b7a02))

## [1.0.2](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v1.0.1...mcp-server-v1.0.2) (2026-04-25)


### Bug Fixes

* **docker:** upgrade openssl to remediate 8 CVEs ([#177](https://github.com/Elnora-AI/elnora-mcp-server/issues/177)) ([8da47f6](https://github.com/Elnora-AI/elnora-mcp-server/commit/8da47f68bf113bdd1af81655675668ebe30e66e6)), closes [#174](https://github.com/Elnora-AI/elnora-mcp-server/issues/174) [#128](https://github.com/Elnora-AI/elnora-mcp-server/issues/128) [#63](https://github.com/Elnora-AI/elnora-mcp-server/issues/63) [#142](https://github.com/Elnora-AI/elnora-mcp-server/issues/142) [#144](https://github.com/Elnora-AI/elnora-mcp-server/issues/144) [#143](https://github.com/Elnora-AI/elnora-mcp-server/issues/143) [#172](https://github.com/Elnora-AI/elnora-mcp-server/issues/172)

## [1.0.1](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v1.0.0...mcp-server-v1.0.1) (2026-04-24)


### Bug Fixes

* **docker:** upgrade openssl to remediate 5 HIGH CVEs (Inspector findings) ([#167](https://github.com/Elnora-AI/elnora-mcp-server/issues/167)) ([2069460](https://github.com/Elnora-AI/elnora-mcp-server/commit/2069460718d905e3b4c3e78d3358c3b60cf1d66a)), closes [#128](https://github.com/Elnora-AI/elnora-mcp-server/issues/128) [#63](https://github.com/Elnora-AI/elnora-mcp-server/issues/63) [#142](https://github.com/Elnora-AI/elnora-mcp-server/issues/142) [#144](https://github.com/Elnora-AI/elnora-mcp-server/issues/144) [#143](https://github.com/Elnora-AI/elnora-mcp-server/issues/143)

## [1.0.0](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v0.13.0...mcp-server-v1.0.0) (2026-04-21)


### ⚠ BREAKING CHANGES

* **tools:** align tool names with CLI registry (v1.0.0) ([#163](https://github.com/Elnora-AI/elnora-mcp-server/issues/163))

### Features

* **tools:** align tool names with CLI registry (v1.0.0) ([#163](https://github.com/Elnora-AI/elnora-mcp-server/issues/163)) ([caa18ec](https://github.com/Elnora-AI/elnora-mcp-server/commit/caa18ec304060a4572953c2fb3d8bfec02b5fc35))

## [0.13.0](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v0.12.3...mcp-server-v0.13.0) (2026-04-16)


### Features

* **ci:** batch safe Dependabot updates twice weekly ([#157](https://github.com/Elnora-AI/elnora-mcp-server/issues/157)) ([5733de8](https://github.com/Elnora-AI/elnora-mcp-server/commit/5733de8d06555868ef5fdd5576534d914e479b00))


### Bug Fixes

* **ci:** add id-token permission for dep-batch-review OIDC auth ([#159](https://github.com/Elnora-AI/elnora-mcp-server/issues/159)) ([efd52e8](https://github.com/Elnora-AI/elnora-mcp-server/commit/efd52e8b2b03569b3e2fdb24b5b63bace1592f64))
* **deps:** automated vulnerability remediation 2026-04-15 ([#150](https://github.com/Elnora-AI/elnora-mcp-server/issues/150)) ([ec2d80f](https://github.com/Elnora-AI/elnora-mcp-server/commit/ec2d80f7e16b70f7dbed7613f9fc5fd74228d89a))
* **deps:** automated vulnerability remediation 2026-04-15 ([#153](https://github.com/Elnora-AI/elnora-mcp-server/issues/153)) ([d89b99b](https://github.com/Elnora-AI/elnora-mcp-server/commit/d89b99b5b50e2b43e4da46099be2dc7961454c4b))
* **deps:** automated vulnerability remediation 2026-04-16 ([#156](https://github.com/Elnora-AI/elnora-mcp-server/issues/156)) ([233d577](https://github.com/Elnora-AI/elnora-mcp-server/commit/233d577bd96db60b6ff93da62d44bac666d5cb15)), closes [#155](https://github.com/Elnora-AI/elnora-mcp-server/issues/155)

## [0.12.3](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v0.12.2...mcp-server-v0.12.3) (2026-04-15)


### Bug Fixes

* **deps:** automated vulnerability remediation 2026-04-11 ([#141](https://github.com/Elnora-AI/elnora-mcp-server/issues/141)) ([e7bcece](https://github.com/Elnora-AI/elnora-mcp-server/commit/e7bcece41ceb68c052f16e0e9547daec750e7ce9)), closes [#139](https://github.com/Elnora-AI/elnora-mcp-server/issues/139)
* **deps:** automated vulnerability remediation 2026-04-12 ([#147](https://github.com/Elnora-AI/elnora-mcp-server/issues/147)) ([322c58b](https://github.com/Elnora-AI/elnora-mcp-server/commit/322c58b938eef4bd054c0226a537366a5c952572)), closes [#139](https://github.com/Elnora-AI/elnora-mcp-server/issues/139)
* **docker:** update node:24-slim base image to patch OpenSSL CVEs ([#133](https://github.com/Elnora-AI/elnora-mcp-server/issues/133)) ([f589d6a](https://github.com/Elnora-AI/elnora-mcp-server/commit/f589d6aeca3101007f53647dd7d6308da68fc4e2))

## [0.12.2](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v0.12.1...mcp-server-v0.12.2) (2026-04-08)


### Bug Fixes

* **ci:** add GitHub issue cross-references to auto-fix PRs ([#132](https://github.com/Elnora-AI/elnora-mcp-server/issues/132)) ([e2fd917](https://github.com/Elnora-AI/elnora-mcp-server/commit/e2fd91790b715ac1b774c59ac4d5179fa59d10f5))
* **ci:** use correct model ID for claude-code-action ([#127](https://github.com/Elnora-AI/elnora-mcp-server/issues/127)) ([cbc249b](https://github.com/Elnora-AI/elnora-mcp-server/commit/cbc249bfc3610f162efb9fec2e0d00e85cd09ea6))
* **deps:** automated vulnerability remediation 2026-04-08 ([#131](https://github.com/Elnora-AI/elnora-mcp-server/issues/131)) ([35bb647](https://github.com/Elnora-AI/elnora-mcp-server/commit/35bb647ad7f9ac6010eb6948a74ce9d112feb76b))

## [0.12.1](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v0.12.0...mcp-server-v0.12.1) (2026-04-08)


### Bug Fixes

* **ci:** correct claude-code-action parameters and permissions ([#125](https://github.com/Elnora-AI/elnora-mcp-server/issues/125)) ([e9d2d48](https://github.com/Elnora-AI/elnora-mcp-server/commit/e9d2d48f501f1d326d2915c3c22578ad55160161))

## [0.12.0](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v0.11.1...mcp-server-v0.12.0) (2026-04-08)


### Features

* **ci:** automated vulnerability remediation pipeline ([#123](https://github.com/Elnora-AI/elnora-mcp-server/issues/123)) ([2b32240](https://github.com/Elnora-AI/elnora-mcp-server/commit/2b322406164a709cce06f2c6c7b342b76bd0002a))

## [0.11.1](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v0.11.0...mcp-server-v0.11.1) (2026-04-08)


### Bug Fixes

* **deps:** patch vite to &gt;=8.0.5 for SEC-304, SEC-305, SEC-306 ([#112](https://github.com/Elnora-AI/elnora-mcp-server/issues/112)) ([15b5b8e](https://github.com/Elnora-AI/elnora-mcp-server/commit/15b5b8eb394470c0fb42908f8b49be8080a00581))

## [0.11.0](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v0.10.6...mcp-server-v0.11.0) (2026-03-31)


### Features

* consume platform refresh tokens for 30-day MCP sessions (ELN-513) ([#100](https://github.com/Elnora-AI/elnora-mcp-server/issues/100)) ([a04e6c6](https://github.com/Elnora-AI/elnora-mcp-server/commit/a04e6c697abd87e0043448770211ab09e15b7a03))

## [0.10.6](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v0.10.5...mcp-server-v0.10.6) (2026-03-31)


### Bug Fixes

* **deps:** resolve SEC-274, SEC-275, SEC-276 dependency vulnerabilities ([#98](https://github.com/Elnora-AI/elnora-mcp-server/issues/98)) ([4d8e3a0](https://github.com/Elnora-AI/elnora-mcp-server/commit/4d8e3a0bae52676ee6dfb23f89ca22cf366833a3))

## [0.10.5](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v0.10.4...mcp-server-v0.10.5) (2026-03-30)


### Bug Fixes

* persist OAuth client registrations in Redis (ELN-570) ([#96](https://github.com/Elnora-AI/elnora-mcp-server/issues/96)) ([1f04d9d](https://github.com/Elnora-AI/elnora-mcp-server/commit/1f04d9d050f7ea2d886f7a08d332bb21d8a107cb))

## [0.10.4](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v0.10.3...mcp-server-v0.10.4) (2026-03-27)


### Bug Fixes

* retrigger release-please after branch cleanup ([#88](https://github.com/Elnora-AI/elnora-mcp-server/issues/88)) ([da04df0](https://github.com/Elnora-AI/elnora-mcp-server/commit/da04df0840d60cf7af0e19071ebc013da6d2a10e))
* update node:24-slim base image digest ([#87](https://github.com/Elnora-AI/elnora-mcp-server/issues/87)) ([0b47813](https://github.com/Elnora-AI/elnora-mcp-server/commit/0b4781389f999b1548d979b939b8c1a18f4cfa8f))

## [0.10.3](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v0.10.2...mcp-server-v0.10.3) (2026-03-27)


### Bug Fixes

* trigger release for dependency security patches ([#85](https://github.com/Elnora-AI/elnora-mcp-server/issues/85)) ([b475c8a](https://github.com/Elnora-AI/elnora-mcp-server/commit/b475c8a0d9fdade0fb3e3e34c6747e3cef5487e9))

## [0.10.2](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v0.10.1...mcp-server-v0.10.2) (2026-03-26)


### Bug Fixes

* upgrade picomatch to 4.0.4 for CVE-2026-33672 ([#76](https://github.com/Elnora-AI/elnora-mcp-server/issues/76)) ([1ad0824](https://github.com/Elnora-AI/elnora-mcp-server/commit/1ad0824fe465f67b7de1dcde0db1d6b9eb5163e0))

## [0.10.1](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v0.10.0...mcp-server-v0.10.1) (2026-03-24)


### Bug Fixes

* override tar and minimatch to resolve remaining CVEs ([#70](https://github.com/Elnora-AI/elnora-mcp-server/issues/70)) ([4e280c8](https://github.com/Elnora-AI/elnora-mcp-server/commit/4e280c840a9ac4255a6f662f331d032737a4a694))

## [0.10.0](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v0.9.1...mcp-server-v0.10.0) (2026-03-24)


### Features

* upgrade from Node 22 to Node 24 LTS ([#68](https://github.com/Elnora-AI/elnora-mcp-server/issues/68)) ([d47ae00](https://github.com/Elnora-AI/elnora-mcp-server/commit/d47ae004384426a53e7f03be8cef961de923d1af))

## [0.9.1](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v0.9.0...mcp-server-v0.9.1) (2026-03-23)


### Bug Fixes

* enable trust proxy for ALB compatibility ([#35](https://github.com/Elnora-AI/elnora-mcp-server/issues/35)) ([c942b08](https://github.com/Elnora-AI/elnora-mcp-server/commit/c942b08c36f3d072e29b141983586024c1f68027))
* filter Inspector findings to MCP server ECR repo only ([#65](https://github.com/Elnora-AI/elnora-mcp-server/issues/65)) ([6d5f773](https://github.com/Elnora-AI/elnora-mcp-server/commit/6d5f7733ba79650e930d838d5e92b98f9f739240))
* resolve 13 AWS Inspector vulnerabilities ([#66](https://github.com/Elnora-AI/elnora-mcp-server/issues/66)) ([4117764](https://github.com/Elnora-AI/elnora-mcp-server/commit/41177647e774315c6f2c88c0aa3b5a5816e3acc5))

## [0.9.0](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v0.8.0...mcp-server-v0.9.0) (2026-03-14)


### Features

* **security:** harden API client and add response formatting ([#33](https://github.com/Elnora-AI/elnora-mcp-server/issues/33)) ([f52997f](https://github.com/Elnora-AI/elnora-mcp-server/commit/f52997f9761db988d6422d3593ce5d27dfe4f79c))

## [0.8.0](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v0.7.0...mcp-server-v0.8.0) (2026-03-12)


### Features

* **ci:** switch from static AWS keys to OIDC federation ([36e10c9](https://github.com/Elnora-AI/elnora-mcp-server/commit/36e10c92261273f5469521ffb57115f6e428201c))
* **ci:** switch GitHub Actions from static AWS keys to OIDC federation ([#32](https://github.com/Elnora-AI/elnora-mcp-server/issues/32)) ([5b44bfb](https://github.com/Elnora-AI/elnora-mcp-server/commit/5b44bfbcd780dab1356ccabfc47a5899d91768c9))


### Reverts

* undo direct-to-main OIDC change (will redo as PR) ([153a87f](https://github.com/Elnora-AI/elnora-mcp-server/commit/153a87f4ea5063a5a2f48d8bb47ae622468189a6))

## [0.7.0](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v0.6.0...mcp-server-v0.7.0) (2026-03-09)


### Features

* **auth:** Redis-backed token persistence ([#28](https://github.com/Elnora-AI/elnora-mcp-server/issues/28)) ([87b265a](https://github.com/Elnora-AI/elnora-mcp-server/commit/87b265a154a3e16e69e0d6bc663d22622fe95239))

## [0.6.0](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v0.5.2...mcp-server-v0.6.0) (2026-03-07)


### Features

* **mcp:** add org_id support to ElnoraApiClient and org-scoped tools ([11f8cac](https://github.com/Elnora-AI/elnora-mcp-server/commit/11f8cac92c2cbc1f13cb68d5bf1eeef85812f845))


### Bug Fixes

* **auth:** add X-Service-Key header and use SDK error types ([#26](https://github.com/Elnora-AI/elnora-mcp-server/issues/26)) ([9ae49ee](https://github.com/Elnora-AI/elnora-mcp-server/commit/9ae49ee6ce9b84d74306757ceaceb24fa0338dc0))

## [0.5.2](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v0.5.1...mcp-server-v0.5.2) (2026-03-06)


### Bug Fixes

* **ci:** allow same version in publish workflow ([#23](https://github.com/Elnora-AI/elnora-mcp-server/issues/23)) ([134a6a2](https://github.com/Elnora-AI/elnora-mcp-server/commit/134a6a236938c238d9e425a2e9cb2907bbcd7342))

## [0.5.1](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v0.5.0...mcp-server-v0.5.1) (2026-03-06)


### Bug Fixes

* **ci:** extract semver from release-please component tags ([#21](https://github.com/Elnora-AI/elnora-mcp-server/issues/21)) ([9e47c13](https://github.com/Elnora-AI/elnora-mcp-server/commit/9e47c1398b225694beb3b911103069e2e3fba7f8))

## [0.5.0](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v0.4.2...mcp-server-v0.5.0) (2026-03-06)


### ⚠ BREAKING CHANGES

* security hardening, auth overhaul, CI/CD fixes, expanded tool coverage, and documentation refresh

### Features

* security hardening, auth overhaul, CI/CD fixes, expanded tool coverage, and documentation refresh ([ebcdcb1](https://github.com/Elnora-AI/elnora-mcp-server/commit/ebcdcb144c457104d3e29fbb4bb680024db29df4))


### Bug Fixes

* sync package version to 0.4.3 and add version extraction to publish workflow ([4433c44](https://github.com/Elnora-AI/elnora-mcp-server/commit/4433c4483b4f505eba5b68de0fab71af30d2a547))
* use HMAC for rate-limiter key hashing to satisfy CodeQL ([3bcf13c](https://github.com/Elnora-AI/elnora-mcp-server/commit/3bcf13c6b8ed6ee4580f47c9c7eca39aa6abac56))
* use non-crypto hash for rate-limiter keys to resolve CodeQL alert ([3588066](https://github.com/Elnora-AI/elnora-mcp-server/commit/358806634b27acead8238732fb53ce7da85d8ebb))

## [0.4.2](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v0.4.1...mcp-server-v0.4.2) (2026-03-06)


### Bug Fixes

* use ipKeyGenerator to resolve express-rate-limit IPv6 warning ([#16](https://github.com/Elnora-AI/elnora-mcp-server/issues/16)) ([61778a4](https://github.com/Elnora-AI/elnora-mcp-server/commit/61778a4ddd2e5054b0b565651b6e5ef8422e3e0e))

## [0.4.1](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v0.4.0...mcp-server-v0.4.1) (2026-03-06)


### Bug Fixes

* default HOST to 0.0.0.0 so ECS health checks can connect ([#14](https://github.com/Elnora-AI/elnora-mcp-server/issues/14)) ([8fa4c8c](https://github.com/Elnora-AI/elnora-mcp-server/commit/8fa4c8cc0cf4aaead25e9b910bce936c12b96360))

## [0.4.0](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v0.3.0...mcp-server-v0.4.0) (2026-03-06)


### Features

* add API key auth, expand tool coverage, and harden security ([#11](https://github.com/Elnora-AI/elnora-mcp-server/issues/11)) ([3d51d39](https://github.com/Elnora-AI/elnora-mcp-server/commit/3d51d393b800f80f2489a5d49223015948f5b559))

## [0.3.0](https://github.com/Elnora-AI/elnora-mcp-server/compare/mcp-server-v0.2.0...mcp-server-v0.3.0) (2026-03-05)


### Features

* add release-please for automatic changelog and npm publishing ([#9](https://github.com/Elnora-AI/elnora-mcp-server/issues/9)) ([3812bc2](https://github.com/Elnora-AI/elnora-mcp-server/commit/3812bc22cdfb832710d947895209b98aba178570))
* **auth:** OAuth 2.1 proxy AS with SDK v1.27 ([#5](https://github.com/Elnora-AI/elnora-mcp-server/issues/5)) ([4151229](https://github.com/Elnora-AI/elnora-mcp-server/commit/41512290fa1c1690adeb08a32040c78fd712e175))
* initial release of Elnora MCP Server ([a9a17f9](https://github.com/Elnora-AI/elnora-mcp-server/commit/a9a17f90a127aec7c98f62d43549a33a60ce893e))
* prepare for MCP Registry registration ([#2](https://github.com/Elnora-AI/elnora-mcp-server/issues/2)) ([3ecf8fc](https://github.com/Elnora-AI/elnora-mcp-server/commit/3ecf8fc803b1b7dba4333faf5eca44766cc70c6a))


### Bug Fixes

* **ci:** re-add --provenance flag now that repo is public ([9da065b](https://github.com/Elnora-AI/elnora-mcp-server/commit/9da065bbd52859bd969f00c8604d596e2a889976))
* **ci:** remove --provenance flag for private repo npm publish ([325d405](https://github.com/Elnora-AI/elnora-mcp-server/commit/325d4051ae19a760d0a84bcd3cf321ea8e802b30))
* **ci:** skip CodeQL on private repos ([abdf017](https://github.com/Elnora-AI/elnora-mcp-server/commit/abdf017fb229c84a7f07c5d1a3e235c5ad7f1d93))
* **docs:** correct MCP transport type in client setup instructions ([#4](https://github.com/Elnora-AI/elnora-mcp-server/issues/4)) ([191128a](https://github.com/Elnora-AI/elnora-mcp-server/commit/191128a0d609b2199520145bc8f0d2e7415d3ee0))
* raise limits for real-world usage, add MCP spec-compliant 405 handlers ([#6](https://github.com/Elnora-AI/elnora-mcp-server/issues/6)) ([05c393c](https://github.com/Elnora-AI/elnora-mcp-server/commit/05c393cd7ce3c6a09962572dfb97e349b643806d))
* use correct transport type key in server.json remotes ([#3](https://github.com/Elnora-AI/elnora-mcp-server/issues/3)) ([518fc62](https://github.com/Elnora-AI/elnora-mcp-server/commit/518fc62093cfa294950c8b1a0abc450aca6b4a49))

## [Unreleased]

## [0.1.0] - 2026-02-27

### Added

- Initial release of Elnora MCP Server
- 8 MCP tools: `elnora_create_task`, `elnora_list_tasks`, `elnora_get_task_messages`,
  `elnora_send_message`, `elnora_list_files`, `elnora_get_file_content`,
  `elnora_upload_file`, `elnora_generate_protocol`
- HTTP transport (Streamable HTTP) with OAuth 2.1 and API key authentication
- Protected Resource Metadata endpoint (RFC 9728)
- Health check endpoint
