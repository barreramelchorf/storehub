# Plan de actualización de Kubernetes: k3s 1.34.3 → 1.37.3

Estado: **Fase 1, solo plan**. No se cambió nada en el servidor ni en el clúster. Fecha de los datos: 2026-12-05.

Convenciones del documento:

- **[V]** = verificado hoy con lectura (kubectl get/describe, ssh de lectura, `helm template` local, notas de versión oficiales).
- **[N]** = no verificado: es una suposición o algo que solo se puede probar en el ensayo (sección 5).
- `$VPS` = el nodo (acceso según las notas privadas de operación; no se documenta aquí). `$NODE` = nombre del nodo.
- Sin IPs, sin tokens, sin datos de clientes en este archivo.

---

## 0. Resumen y hallazgos que cambian el plan

1. **Meta confirmada [V]**: k3s `v1.37.3+k3s1` existe (publicada 2026-12-02). Últimos parches por minor: 1.35.11, 1.36.7, 1.37.3.
   `v1.34.13` es el último 1.34; **no hace falta pasar por él** (los parches de una misma minor se pueden saltar). Menos pasos = menos caídas.
   Ruta propuesta: `1.34.3 → 1.35.11 → 1.36.7 → 1.37.3` (3 saltos). El fin de vida de 1.34 que indicaste (27-oct-2026) ya pasó [dato tuyo, no verificado].
2. **El primer salto cambia Traefik de golpe [V]**: de chart 37.1.1 / Traefik **3.5.1** a chart 40.1.8 / Traefik **3.7.19** (en 1.37 queda chart 42.4.101).
   Traefik es la única entrada de prod. Es el riesgo funcional más grande y se presenta en el salto 1, no en el 3.
3. **cert-manager 1.15.3 no soporta oficialmente nada ≥ 1.33 [V]** (1.15 soporta 1.25→1.32). Ya estamos fuera de soporte con 1.34.
   La versión más nueva, 1.21.x, soporta 1.33→1.36. **Ninguna versión estable de cert-manager soporta 1.37** (1.22 solo tiene `alpha.0` del 2026-11-24).
   Esto es una decisión tuya (sección 8): llegar a 1.37 con cert-manager "no soportado" o quedarse en 1.36.
4. **Las renovaciones de certificados caen el 26–28 dic 2026 [V]** (renewalTime de los 3 Certificates; vencen 25–27 ene 2027). No tocar cert-manager ni Traefik entre el 24 y el 30 dic.
5. **El kubeconfig de la Mac tiene un certificado de cliente que vence el 2027-01-29 [V]** (el del servidor ya fue renovado hasta 2027-10-18). Si el secreto `KUBECONFIG` de GitHub es una copia de ese mismo archivo, los despliegues por CI dejarán de funcionar ese día. No lo puedo ver [N]. Conviene corregirlo con o sin actualización.
6. **No usar `kubectl drain` [V por razonamiento, N en práctica]**: con un solo nodo, el nodo cordonado no puede alojar los pods de reemplazo, y los PDB de api/web (`maxUnavailable: 1`) dejarían el drain esperando para siempre. El plan no usa drain.
7. **Sin APIs obsoletas ni eliminadas en uso [V]** (sección 1.4).
8. **Hay otra sesión desplegando ahora mismo [V]**: los pods de prod tenían 4 minutos al empezar la revisión (v0.47.7) y los de staging 10 minutos. Hace falta congelar despliegues (sección 8).
9. **Pendiente de reinicio por kernel [V]**: `/var/run/reboot-required` existe (kernel en uso 6.8.0-149), hay parches apt pendientes, y el nodo lleva 12 días encendido.

---

## 1. Inventario

### 1.1 Nodo y k3s [V]

| Elemento | Valor |
|---|---|
| Nodo | 1 nodo, rol control-plane, Ready, edad 309 d |
| k3s | v1.34.3+k3s1 (binario en `/usr/local/bin/k3s`, instalado con el script oficial, unidad systemd `k3s`, `Type=notify`, `KillMode=process`) |
| ExecStart | `k3s server` sin flags; solo `/etc/rancher/k3s/config.yaml` con `kubelet-arg: image-gc-high-threshold=70, image-gc-low-threshold=60` |
| Containerd | 2.1.5-k3s1 (sin `config.toml.tmpl`, sin `registries.yaml`) |
| SO | Ubuntu 24.04.3, kernel 6.8.0-149, **cgroup v2** (`cgroup2fs`), iptables 1.8.10 (nf_tables), 4 CPU, 8 GB RAM, sin swap |
| Disco | 145 GB, 40 GB usados (28 %). `agent/containerd` ocupa 35 GB (imágenes). Metadatos de containerd (`meta.db`): 70 MB |
| Datastore | **SQLite vía kine**: `/var/lib/rancher/k3s/server/db/state.db` (20 MB) + `-wal` (6,5 MB) + `-shm`. El directorio `db/etcd/` solo contiene un archivo `name` de 19 bytes: **etcd no está en uso** |
| Certificados k3s | CA hasta 2036. Certs de servidor y cliente hasta 2027-10/11 (renovados el 2026-10-18 y 2026-11-23). Salud: `k3s certificate check` todo OK |
| Respaldos automáticos | No hay (ni cron ni timers) |
| Ingress / LB | Traefik detrás de `svclb-traefik` (klipper-lb v0.4.13), `externalTrafficPolicy: Local` |
| Otros | `/usr/local/bin/k3s-killall.sh` y `k3s-uninstall.sh` presentes. Sin usuario `kubelet` (la nota urgente de 1.35.10+/1.36.7/1.37.3 sobre `/etc/subuid` no aplica) |

### 1.2 Componentes en el clúster [V]

| Componente | Versión actual | Cómo se instala | Dueño |
|---|---|---|---|
| Traefik | 3.5.1, chart `traefik-37.1.1+up37.1.0` | HelmChart de k3s (`manifests/traefik.yaml`, k3s lo reescribe en cada arranque) | k3s |
| Traefik CRDs | chart `traefik-crd-37.1.1`; incluye los 5 CRDs estándar de Gateway API (`gatewayclasses`, `gateways`, `grpcroutes`, `httproutes`, `referencegrants`) | HelmChart de k3s | k3s |
| HelmChartConfig `traefik` | `service.spec.externalTrafficPolicy: Local` | `kubectl apply` manual de `infra/infrastructure/traefik/helmchartconfig.yaml` (no está en Pulumi) | nosotros |
| CoreDNS | 1.13.1 | manifests de k3s | k3s |
| metrics-server | v0.8.0 | manifests de k3s | k3s |
| local-path-provisioner | v0.0.32 (StorageClass `local-path`, **reclaimPolicy Delete**) | manifests de k3s | k3s |
| klipper-lb | v0.4.13 | k3s | k3s |
| cert-manager | v1.15.3 (controller, cainjector, webhook) | Pulumi, stack `cert-manager/support` (55 recursos), `k8s.helm.v3.Chart` renderizado del lado del cliente con `installCRDs: true` (no hay release de Helm) | nosotros |
| ClusterIssuers | `letsencrypt-prod` (HTTP-01 vía Traefik), `letsencrypt-dns` (DNS-01 con webhook Hostinger) | Pulumi | nosotros |
| Apps | `storehub-prod` y `storehub-staging` (api, web, worker, Job `db-migrate`); datos en `storehub-data-{prod,staging}` (Postgres 17.12, Garage 2.5.0, Redis 7.4.12) | Pulumi (`infra/applications/storehub`) | nosotros |

Observaciones [V]:

- Los 3 Certificates (`storehub-tls-prod`, `tls-xalli-top`, `storehub-tls-staging`) usan `letsencrypt-prod` y están Ready.
- `letsencrypt-dns` apunta a un webhook de Hostinger que **no está desplegado** (en `cert-manager` solo hay 3 pods). Ningún Certificate lo usa. No bloquea nada, pero no existe emisión DNS-01 hoy.
- No hay objetos de Gateway API (`gateways`, `httproutes`, ...): el choque con los CRDs que trae k3s 1.37 es solo de propiedad de los CRDs (sección 3).
- Hay 2 PVC huérfanos en el namespace `default` (`data-vault-0`, `data-cert-manager-vault-0`, 4 KB cada uno, sin pods) y un Ingress `minio-public` en `storehub-data-prod` cuyo backend (`service minio`) no existe. No se tocan. Recordatorio: los PV son `Delete`, así que **borrar un PVC o un namespace borra los datos**.
- PDB en prod: `api` y `web`, `maxUnavailable: 1`. HPA `autoscaling/v2`: api 2–6 y web 2–6 en prod; staging 1–1 y 1–2.
- `Pulumi` no fija `replicas`: si algo se escala a 0, hay que devolverlo a mano.

### 1.3 Manifiestos en el repo

- `infra/applications/storehub/kubernetes/index.ts` y `data-v2/index.ts` [V, leídos]: solo usan APIs GA: `core/v1`, `apps/v1`, `batch/v1`, `networking.k8s.io/v1` (Ingress), `autoscaling/v2`, `policy/v1`, `rbac.authorization.k8s.io/v1`.
- `infra/infrastructure/cert-manager/index.ts` [V]: `core/v1` Namespace, `helm.v3.Chart` (cert-manager v1.15.3), dos `ClusterIssuer` `cert-manager.io/v1`.
- Los Deployments usan `startupProbe`, `livenessProbe`, `readinessProbe` y `preStop sleep 10`, `terminationGracePeriodSeconds: 40`. Nada de esto cambia en 1.35–1.37.
- No hay `hostUsers`, `externalIPs`, ni `ipvs` en el código.

### 1.4 Escaneo de APIs obsoletas o eliminadas

| Herramienta | Contra | Resultado [V] |
|---|---|---|
| kubent 0.7.3 `-t 1.37` | clúster + 34 releases de Helm (secretos) | 0 hallazgos |
| pluto 5.24.6 `--target-versions k8s=v1.37.0` (`detect-helm`, `detect-api-resources`) | clúster | 0 hallazgos |
| Métrica `apiserver_requested_deprecated_apis` | API server en vivo | solo `componentstatuses v1` y `endpoints v1` (obsoletas, no eliminadas, y las pide una herramienta externa, no nuestro código) |
| Revisión manual de los CHANGELOG 1.35/1.36/1.37 | secciones "Urgent Upgrade Notes" y "Removal" | ver sección 3 |

Límites [N]: los conjuntos de reglas de kubent/pluto llegan hasta 1.32; para 1.33–1.37 la revisión es la manual de los CHANGELOG.
Contra el **código** no hay herramienta que lea TypeScript de Pulumi: la conclusión sale de leer qué clases del SDK usa. La prueba real es `pulumi preview` de los 3 stacks después de cada salto (sección 6, paso V5). No lo ejecuté.

---

## 2. Matriz de compatibilidad

### 2.1 Componentes que trae cada versión de k3s [V, notas de versión de k3s]

| | 1.34.3 (hoy) | 1.35.11 | 1.36.7 | 1.37.3 |
|---|---|---|---|---|
| Kubernetes | 1.34.3 | 1.35.11 | 1.36.7 | 1.37.3 |
| containerd | 2.1.5-k3s1 | 2.2.10-k3s1 | 2.3.7-k3s1.36 | 2.3.7-k3s1 |
| runc | n/d | 1.5.3 | 1.5.3 | 1.5.3 |
| Flannel | n/d | 0.28.11 | 0.28.11 | 0.28.11 |
| kine | n/d | 0.16.9 | 0.16.9 | 0.17.8 |
| SQLite | n/d | 3.54.1 | 3.54.1 | 3.54.1 |
| Traefik (imagen) | 3.5.1 | **3.7.19** | 3.7.19 | 3.7.19 |
| Chart de Traefik | 37.1.1 | **40.1.8** | 40.1.8 | **42.4.101** (upstream 42.4.1) |
| Gateway API CRDs | dentro del chart traefik-crd | dentro del chart traefik-crd (1.7.0) | igual | **chart propio `gateway-api-crd` 1.7.1** |
| CoreDNS | 1.13.1 | 1.15.0 | 1.15.0 | 1.15.0 |
| metrics-server | 0.8.0 | 0.9.1 | 0.9.1 | 0.9.1 |
| local-path-provisioner | 0.0.32 | 0.0.37 | 0.0.37 | 0.0.37 |
| helm-controller | n/d | 0.17.11 | 0.17.11 | 0.17.11 |

(n/d = no leí la nota de 1.34.3; k3s 1.35.0 traía runc 1.4.0, Flannel 0.27.4, kine 0.14.9 y SQLite 3.50.4, así que todos suben. Containerd, Traefik, CoreDNS, metrics-server y local-path de 1.34.3 sí son los que corren hoy [V].)

### 2.2 Herramientas nuestras

| Herramienta | Hoy | Estado frente a 1.35 / 1.36 / 1.37 |
|---|---|---|
| **cert-manager** | v1.15.3 (soporta oficialmente K8s 1.25–1.32) | Ya fuera de soporte con 1.34. Versiones y soporte oficial: 1.19 → 1.31–1.35; 1.20 → 1.32–1.35; **1.21 → 1.33–1.36 (probada 1.33–1.36)**; 1.22 → solo `alpha.0`. Para 1.37 **no existe versión soportada** |
| Chart de Traefik (k3s) | 37.1.1 | Lo impone k3s: 40.1.8 en 1.35/1.36, 42.4.101 en 1.37. Exige K8s ≥ 1.30 (42) y Traefik ≥ 3.6 (40). No se puede mantener la imagen 3.5.1 |
| Nuestro `HelmChartConfig` | `service.spec.externalTrafficPolicy: Local` | **[V]** con `helm template` local de los charts 40.0.0 y 42.4.1, `service.spec.externalTrafficPolicy` y `service.spec.ipFamilyPolicy` siguen vigentes. La ruptura "Service spec alineado con Kubernetes" del chart 40 ya la cumple nuestra sintaxis. Confirmar en el clúster tras el salto |
| metrics-server | 0.8.0 | Lo cambia k3s a 0.9.x. Es lo que alimenta los HPA: verificar `kubectl top` y HPA después de cada salto |
| **Provider `@pulumi/kubernetes`** | 4.18.3 (último publicado: 4.35.1) | Sin tabla oficial de compatibilidad con 1.37 [N]. El provider usa descubrimiento y SSA, y no usamos APIs retiradas. Recomendación: subirlo a 4.35.x **antes** de empezar, en un lote aparte, con `pulumi preview --diff` sin cambios en los 3 stacks |
| Pulumi CLI / SDK | CLI local 3.251.0; `@pulumi/pulumi` 3.142.0 fijado; CI instala CLI **sin versión fija** (`get.pulumi.com`) y usa `npm install` | Fijar versión de CLI en CI y usar `npm ci` (otro lote). No es bloqueante |
| **kubectl local** | 1.30.2 (el servidor ya es 1.34: sesgo fuera de ±1) | Usar `kubectl` 1.35.x tras el salto 1, 1.36.x tras el 2, 1.37.x tras el 3. Descargar los binarios a `~/bin/kubectl-1.3x` sin tocar `brew` |
| helm local | 3.15.2 | Solo se usa para pruebas locales; sin impacto |
| Kubeconfig (Mac / secreto de CI) | cert de cliente vence 2027-01-29 | Ver hallazgo 5 |
| Node/pnpm de la app | sin cambio | La actualización no toca el código de la app |

---

## 3. Notas urgentes de Kubernetes y notas de k3s que nos afectan

### Salto 1: 1.34.3 → 1.35.11

Kubernetes 1.35 [V, CHANGELOG-1.35]:

- **cgroup v1 deja de arrancar por defecto** (`failCgroupV1=true`). Nodo en cgroup v2: **no aplica**.
- `kube-proxy` modo `ipvs` obsoleto. k3s usa iptables: **no aplica**.
- Se elimina `--pod-infra-container-image` del kubelet. k3s lo gestiona; nuestra config no lo usa: **no aplica**.
- `StorageVersionMigration v1alpha1` eliminada. No hay objetos: **no aplica**.
- 1.35.11: el kubelet se niega a arrancar si `/etc/subuid` tiene un rango del usuario `kubelet` que llega a 2³²−1. No existe el usuario `kubelet`: **no aplica**.

k3s [V, notas de versión]:

- **Traefik 3.5.1 → 3.7.19 y chart 37 → 40.1.8.** El aviso oficial de k3s es el cambio de nombre `kubernetesIngressNginx` → `kubernetesIngressNGINX`; **no lo usamos**. Lo que sí puede afectarnos de Traefik 3.6/3.7:
  - 3.6.4 empezó a rechazar con 400 rutas con `%2F`, `%5C`, `%00`, `%3B`, `%25`, `%3F`, `%23`; 3.6.7 volvió el valor por defecto a "permitir". Nuestras URLs (QR, pases, tienda pública) deben probarse con una ruta con caracteres codificados.
  - 3.7.17 (Go 1.27) limita a 500 los valores de cabecera por petición y quita ajustes `GODEBUG` de TLS antiguos.
  - 3.7.0: matchers `Host` con comodín y cambios de RBAC solo del proveedor NGINX.
  - No usamos `IngressRoute`, `Middleware` ni Gateway API: solo `Ingress` estándar con `ingressClassName: traefik` y anotaciones de cert-manager.
- Se reemplazan **containerd (2.1 → 2.2), runc 1.5.3, Flannel, kine 0.16, SQLite 3.54, CoreDNS 1.15, metrics-server 0.9, local-path 0.0.37, klipper-lb**: todos reinician pods del sistema.
- Spegel, cadvisor y las demás entradas de las notas: sin impacto para un solo nodo [N].
- El kubelet nuevo suele recrear los contenedores de **todos** los pods en el primer arranque (cambia el hash de la especificación) [N: medir en el ensayo]. Contar con reinicio de api, web, worker, Postgres, Garage y Redis.

### Salto 2: 1.35.11 → 1.36.7

Kubernetes 1.36 [V, CHANGELOG-1.36]:

- Métrica `volume_operation_total_errors` renombrada a `volume_operation_errors_total` (no tenemos alertas ni dashboards): **no aplica**.
- `externalIPs` de Service marcado como obsoleto con advertencia; no hay Services con `externalIPs`: **no aplica**.
- `git-repo` volume deshabilitado: **no aplica**.
- k3s: containerd pasa a **2.3.7-k3s1.36** (otro cambio mayor de containerd); runc, Traefik y chart sin cambio.

### Salto 3: 1.36.7 → 1.37.3

Kubernetes 1.37 [V, CHANGELOG-1.37]:

- `SELinuxMount` pasa a GA y activo: afecta solo a nodos con SELinux. Ubuntu usa AppArmor: **no aplica** (verificar `getenforce`/`sestatus` ausente en el ensayo [N]).
- API `scheduling.k8s.io/v1alpha2` eliminada (hay que borrar objetos antes). No existen: **no aplica**.
- `eventRecordQPS: 0` ahora significa "sin límite". No configuramos ese parámetro: **no aplica**.
- El kubelet registra su configuración efectiva en el log al arrancar: no pasa nada con un nodo propio.

k3s [V, notas de 1.37.x]:

- **Gateway API CRDs pasan a un chart propio** (`gateway-api-crd` 1.7.1, `takeOwnership: true`, `forceConflicts: true`). Hoy los 5 CRDs de Gateway API los posee el chart `traefik-crd` (Helm). En 1.37 el chart `traefik-crd` 41.6.101 deja de entregarlos; k3s añade la anotación "keep" para que el traspaso no los borre. **Riesgo**: si el traspaso falla, los CRDs se borrarían, pero **no tenemos ningún objeto de Gateway API**, así que el daño sería solo recrear CRDs vacíos. Traefik no usa el proveedor de Gateway (no está activado en nuestros valores).
- Chart de Traefik 40 → **42.4.101**: requiere K8s ≥ 1.30; renombra opciones de `logs` y `providers.file` (no las usamos).
- kine 0.17.x y etcd 3.7.1 (no usada): el esquema de `state.db` puede cambiar en un sentido que el binario viejo no lee. **Por eso el rollback exige restaurar `state.db`** (sección 7).
- cert-manager: sin versión soportada (ver hallazgo 3).

---

## 4. Respaldos antes de empezar

Todo se hace **dentro de la ventana** (el contenido del respaldo debe ser el estado justo antes del salto 1), con congelación de despliegues. Los comandos de lectura/respaldo no cambian el clúster, pero igualmente se ejecutan solo con tu OK. Carpeta de trabajo: `B=/root/backups/$(date +%Y%m%d-%H%M)-k8s-upgrade-pre` en el VPS, y la misma en la Mac `~/storehub-backups/<mismo nombre>/`.

Estado actual [V]: ya existen respaldos de Postgres por promoción (carpetas `YYYYMMDD-HHMM-prod-pre-vX`, con `storehub.dump` y `SHA256SUMS`). El volumen total de datos es pequeño: Postgres prod 68 MB, staging 67 MB, Garage prod 17 MB, el resto bajo 1 MB.

### 4.1 Pre-requisito: consistencia de aplicaciones

```bash
# Antes de respaldar: que no haya cobros Point pendientes ni migraciones en curso (solo lectura).
kubectl -n storehub-prod get jobs,pods
kubectl exec -n storehub-data-prod postgres-v2-0 -- psql -U postgres -d storehub -At \
  -c "select count(*) from sales where created_at > now() - interval '10 minutes'"
```
Criterio: 0 ventas en los últimos 10 minutos (o esperar). Ventana fuera del horario de Xalli (sección 8).

### 4.2 pg_dump verificado de prod y staging (mismo procedimiento que en las promociones)

```bash
for ENV in prod staging; do
  NS=storehub-data-$ENV
  D=$B/$ENV; mkdir -p "$D"
  kubectl exec -n $NS postgres-v2-0 -- pg_dump -U postgres -d storehub -Fc > "$D/storehub.dump"
  # verificación 1: el dump es legible
  kubectl exec -i -n $NS postgres-v2-0 -- pg_restore -l < "$D/storehub.dump" | head -5
  ( cd "$D" && sha256sum storehub.dump > SHA256SUMS )
done
```
(Esto va en la Mac, y de ahí se copia al VPS con `scp`/`rsync`; igual que las promociones previas: Mac `~/storehub-backups/<carpeta>/` y VPS `/root/backups/<misma carpeta>/`. Después, `sha256sum -c SHA256SUMS` en **ambos** lados.)

Verificación adicional recomendada (en el ensayo, no en prod): restaurar el dump de staging en un Postgres 17 desechable y contar tablas y filas de `tenants` y `sales`.

### 4.3 Garage (objetos: imágenes de pases, logos, documentos)

Garage 2.5.0, una sola réplica, bucket `storehub` [V].

```bash
for ENV in prod staging; do
  NS=storehub-data-$ENV
  # copia consistente de metadatos mientras Garage corre
  kubectl exec -n $NS garage-0 -- /garage meta snapshot
done
```
Después del paso 4.4 (k3s detenido) se copia en frío `/var/lib/rancher/k3s/storage/pvc-*_storehub-data-*_{data,meta}-garage-0` completo (17 MB + 0,3 MB en prod). Con los pods detenidos esa copia es consistente. [N: confirmar `garage meta snapshot` en la versión 2.5.0 en el ensayo; si no existe, queda la copia en frío.]

### 4.4 Copia en frío del clúster (k3s detenido)

`systemctl stop k3s` con `KillMode=process` **deja los contenedores corriendo** [N: comprobar en el ensayo]. Es lo que queremos: el estado de `state.db` queda quieto y el sitio sigue sirviendo con lo que ya estaba cargado.

```bash
sudo systemctl stop k3s
sudo mkdir -p "$B/k3s" && cd "$B/k3s"

# Base de datos del clúster (incluye -wal y -shm: copiar los tres archivos juntos)
sudo cp -a /var/lib/rancher/k3s/server/db/state.db* .
# Token, TLS y credenciales del servidor
sudo tar -C /var/lib/rancher/k3s/server -czf server-secrets.tgz token tls cred etc
# Config de k3s y unidad systemd
sudo tar -czf k3s-config.tgz /etc/rancher/k3s /etc/systemd/system/k3s.service /etc/systemd/system/k3s.service.env
# Binario actual (es lo que permite volver sin descargar nada)
sudo cp -a /usr/local/bin/k3s k3s-v1.34.3
# Metadatos de containerd (70 MB): garantiza que el containerd viejo vea sus imágenes tras un rollback
sudo cp -a /var/lib/rancher/k3s/agent/containerd/io.containerd.metadata.v1.bolt .
# Datos de las aplicaciones (170 MB): solo seguro con los pods detenidos (ver nota)
# sudo tar -C /var/lib/rancher/k3s -czf storage.tgz storage      # requiere k3s-killall.sh (corte total)
sudo chown -R root:root . && sudo chmod -R go-rwx .
sha256sum * io.containerd.metadata.v1.bolt/* > SHA256SUMS
sudo systemctl start k3s     # solo si se decide NO continuar
```
Notas:

- Si en vez de `stop k3s` se usa `k3s-killall.sh` (para copiar `storage/` en frío), hay un corte total de unos minutos. Con los volcados lógicos de 4.2 y 4.3 **no hace falta**; queda como decisión tuya (sección 8).
- El `token` y `tls/` son secretos: el respaldo vive fuera del repo, con permisos 600, igual que los de las notas privadas de operación.
- **Copia fuera del servidor**: traer a la Mac la carpeta completa (`rsync -a`), verificar `shasum -a 256 -c SHA256SUMS`. La Mac y el VPS son dos copias.

### 4.5 Snapshot del VPS (Contabo)

Verificado en la documentación de Contabo (ayuda "How do I create a snapshot of my server?"):

- El snapshot se crea desde el Panel de Cliente (my.contabo.com): botón de snapshot en la fila del VPS; nombre y descripción opcionales; **Crear instantánea**.
- Se guardan de 1 a 3 snapshots según el plan [no sé cuántos permite el nuestro]; **se borran solos a los 30 días**; la fecha exacta sale en el panel. Se restaura con el botón **Rollback** junto al snapshot. El servicio de respaldos automáticos de Contabo es aparte.
- **Esto lo haces tú desde el panel**; no tengo credenciales ni las debo tener. Hazlo con k3s detenido (paso 4.4) para que el disco quede consistente.
- Un snapshot **restaura todo el disco** (incluye los datos que cambiaron después): úsalo solo como última red de seguridad. Mide cuánto tarda la creación y el rollback [N].

---

## 5. Ensayo (no hay segundo clúster)

Objetivo: repetir **la secuencia completa** (backups, 3 saltos, verificaciones, rollback de cada salto) sin tocar prod ni staging.

### 5.1 Entorno desechable

- VM **amd64** (las imágenes de la app son solo amd64; en la Mac son arm64 y se caen), Ubuntu 24.04, kernel 6.8, 4 vCPU, 8 GB RAM, 60 GB de disco. Es la misma arquitectura y tamaño del VPS. Proveedor por horas (Hetzner, Contabo por mes si ya hay cuota, etc.): costo de unos centavos por hora. Decisión tuya (sección 8). Alternativa descartada: Lima/Multipass en la Mac (arm64; emulación x86 lenta y no reproduce tiempos).
- k3s `v1.34.3+k3s1` instalado con el mismo script y el mismo `config.yaml`.
- **Mismos manifiestos**, con un stack de Pulumi nuevo `rehearsal` (copia de `staging`, con contexto de kubectl distinto: `pulumi stack init rehearsal --copy-config-from staging`, `kubernetes:context: rehearsal`, y `Pulumi.rehearsal.yaml` sin dominios de prod). Cuidado: el stack copia **secretos de staging** (Resend, wallet, etc.): poner `POINT_MOCK=true` y quitar las llaves de Resend/Apple/Google del stack del ensayo para que la VM no envíe correos ni notificaciones reales.
- cert-manager 1.15.3 y los ClusterIssuers: instalarlos con el stack `cert-manager` (copia `rehearsal`); los Certificates reales de Let's Encrypt no se pueden emitir (el DNS no apunta a la VM): usar un `Issuer` `selfSigned` en un namespace de prueba para validar el webhook y el controlador.
- Los HelmChart de Traefik los pone k3s solos; aplicar el `HelmChartConfig` del repo.
- **Datos**: restaurar el `storehub.dump` de **staging** (`pg_restore`), no el de prod. Si se quiere ensayar con el de prod, solo con tu autorización expresa, en una VM cifrada y borrada al terminar, nunca en un servicio de terceros sin ese OK: contiene nombres, correos, teléfonos y cumpleaños de clientes.
- **Ensayo opcional del `state.db` real de prod, sin pods**: copiar el `state.db` respaldado (4.4) a la VM, arrancar `k3s server --disable-agent` con el mismo token, y dejarlo así. Valida que kine 0.16/0.17 y el API server abren y migran el estado real, **sin ejecutar ni un pod** (por eso no puede enviar correos ni cobrar). Contiene Secrets de prod: VM cifrada, borrada después. Requiere tu autorización.

### 5.2 Qué ensayar y qué medir

| # | Prueba | Qué se mide / se verifica |
|---|---|---|
| E1 | Procedimiento de respaldo 4.2–4.4 sobre la VM | Tiempos; `stop k3s` deja los contenedores vivos (confirmar `KillMode=process`); `garage meta snapshot` existe |
| E2 | Salto 1 (1.35.11) con tráfico sintético (`curl` en bucle cada 0,5 s contra staging-like y una ruta con `%2F`) | Segundos con 502/503 por pod; si el kubelet recrea todos los pods; Traefik nuevo; `externalTrafficPolicy` queda `Local` |
| E3 | Salto 2 (1.36.7) | Igual; cambio de containerd 2.2 → 2.3 |
| E4 | Salto 3 (1.37.3) | Traspaso de los CRDs de Gateway API (`kubectl get crd | grep gateway` antes y después; `helm ls -n kube-system -a`); chart Traefik 42 |
| E5 | **Rollback de cada salto** (restaurar binario + `state.db` + `meta.db`) y volver a subir | Que el clúster vuelve a Ready con las apps, tiempos, y que `kubectl get nodes/pods` coincide con el estado previo |
| E6 | cert-manager 1.15.3 → 1.21.3 (por minors o en 2 saltos) con Pulumi | Que `pulumi preview` no propone reemplazos de Certificates ni de Secrets; que los Certificates siguen Ready; rollback del chart |
| E7 | Provider `@pulumi/kubernetes` 4.18.3 → 4.35.x | `pulumi preview --diff` sin cambios sobre el stack `rehearsal` en 1.34, 1.35, 1.36 y 1.37 |
| E8 | Humo funcional con `POINT_MOCK=true` | Venta en efectivo, cobro Point (simulador) con propina, QR/pase (sin Apple/Google reales), imágenes de Garage (URL pública) |
| E9 | Pods con `kubectl drain` en el nodo único (solo en el ensayo) | Confirma que el PDB bloquea el drain (justifica no usarlo) |

Criterio de salida del ensayo: E1–E8 sin sorpresas, **rollback de cada salto probado**, y tiempos medidos reemplazan las estimaciones de la sección 6.

Lo que el ensayo **no** puede cubrir (queda como [N] para prod): Apple Wallet/Google Wallet reales, Mercado Pago real con terminal, Let's Encrypt real, IP real del cliente (`externalTrafficPolicy: Local`) detrás del DNS de prod, y el tamaño real de `state.db`.

---

## 6. Procedimiento por salto

### 6.0 Antes de la ventana (días antes; no cambia prod)

1. **Reinicio por kernel** en una ventana propia anterior (así el reinicio no se mezcla con el salto, y se prueba que el nodo arranca limpio). `apt` ya tiene parches pendientes. Requiere tu OK (afecta a prod: unos 2–3 min de caída [N]).
2. Lote de infraestructura: provider `@pulumi/kubernetes` 4.35.x, CLI y `npm ci` fijados en CI. `pulumi preview --diff` sin cambios en `staging`, `prod` y `cert-manager/support` (primero en el stack `rehearsal`).
3. cert-manager → 1.21.3 con Pulumi (stack `support`), **fuera del 24–30 dic**. Prod y staging comparten ese cert-manager.
4. Descargar `kubectl` 1.35, 1.36 y 1.37 a la Mac; renovar el certificado de cliente del kubeconfig (y del secreto `KUBECONFIG` de GitHub).
5. En el VPS, **antes de la ventana**, con k3s corriendo: descargar el binario de cada versión y comprobar el hash, y precargar las imágenes nuevas para acortar la caída:
   ```bash
   V=v1.35.11+k3s1
   cd /root/k3s-upgrade && curl -fsSLO "https://github.com/k3s-io/k3s/releases/download/$V/k3s"
   curl -fsSLO "https://github.com/k3s-io/k3s/releases/download/$V/sha256sum-amd64.txt" && grep ' k3s$' sha256sum-amd64.txt | sha256sum -c
   curl -fsSLO "https://github.com/k3s-io/k3s/releases/download/$V/k3s-images.txt"
   xargs -n1 sudo k3s crictl pull < k3s-images.txt   # solo descarga; espacio libre: 106 GB
   ```
   [N: el nombre exacto del archivo de hashes y si `k3s-images.txt` cubre todo hay que confirmarlo en el ensayo.]
6. Revisar espacio: `df -h /` debe tener > 40 GB libres.

### 6.1 Ventana: arranque común

```text
S0  Congelación de despliegues anunciada por ti (sección 8). Pausar CI: nada de push a main ni tags.
S1  Confirmar baseline: kubectl get nodes,pods -A; certificados Ready; /health OK; sin cobros Point en curso (4.1).
S2  Respaldos 4.2, 4.3, 4.4 con verificación de hashes en VPS y Mac. Snapshot Contabo (4.5).
S3  Comunicar a Xalli el aviso de mantenimiento (decisión tuya).
```
Criterio de no-ir: cualquier hash que no coincide, dump que no lista con `pg_restore -l`, certificados no Ready, o ventas en los últimos 10 minutos.

### 6.2 Salto N (se repite con V = 1.35.11, 1.36.7 y 1.37.3)

Estimación de caída por salto **[N, a reemplazar con las mediciones del ensayo]**:

- API de Kubernetes sin servicio: 1–3 min.
- Si el kubelet recrea todos los pods: api/web/worker con 0 réplicas listas 1–3 min (startupProbe de web renderiza una página real: hasta 60 s por pod).
- Traefik reemplazado (1 réplica): 30–90 s sin entrada. **Es la caída que vería Xalli.**
- Estimación total para el cliente: **3–8 min por salto**, 10–25 min en total más el tiempo de las verificaciones.

Comandos:

```bash
# Con k3s ya detenido por el respaldo 4.4 (los contenedores siguen vivos).
# 1. Instalar el binario (el script no reinicia si se le pide SKIP_START)
curl -sfL https://get.k3s.io | INSTALL_K3S_VERSION=v1.35.11+k3s1 INSTALL_K3S_SKIP_START=true sh -
k3s --version   # debe decir v1.35.11+k3s1

# 2. Arrancar
sudo systemctl start k3s
journalctl -u k3s -f --since "1 min ago"   # observar hasta "k3s is up and running"
```

Verificación después de cada salto (V1–V8). Se ejecutan en este orden, y cada una tiene criterio de parar:

| # | Verificación | Comando / acción | Criterio |
|---|---|---|---|
| V1 | Nodo Ready y versión | `kubectl get nodes -o wide` (con kubectl de la versión nueva) | Ready, versión esperada, containerd esperado |
| V2 | Pods y Jobs | `kubectl get pods -A \| grep -vE 'Running\|Completed'`; `kubectl -n kube-system get jobs` | Sin CrashLoop/Pending; Jobs `helm-install-*` Completed |
| V3 | Traefik y Servicio | `kubectl -n kube-system get deploy traefik -o jsonpath='{.spec.template.spec.containers[0].image}'`; `kubectl get svc traefik -n kube-system -o jsonpath='{.spec.externalTrafficPolicy}'`; `kubectl get helmchartconfig traefik -n kube-system` | Imagen 3.7.19; `Local`; HelmChartConfig sigue presente |
| V4 | CRDs de Gateway API (salto 3) | `kubectl get crd \| grep gateway.networking`; `kubectl -n kube-system get helmchart` | 5 CRDs presentes; `gateway-api-crd` desplegado |
| V5 | Pulumi (solo lectura) | `pulumi preview -s staging --diff`, `-s prod`, `cert-manager/support` | Sin cambios inesperados (si propone reemplazar Deployments o `db-migrate`: parar y revisar la versión del YAML) |
| V6 | cert-manager emite | En un namespace de prueba: `Issuer` `selfSigned` + `Certificate` → Ready; `kubectl get certificate -A`; opcional: renovación forzada del certificado de **staging** con Let's Encrypt real | Webhook, controlador y cainjector sanos; Certificates Ready |
| V7 | TLS y salud públicos | `curl -sS -o /dev/null -w '%{http_code}\n' https://xalli.top/api/health`; ídem `storehub.barreramelchorf.top` y `storehub-staging.barreramelchorf.top`; `echo \| openssl s_client -connect <host>:443 -servername <host> \| openssl x509 -noout -dates -issuer` | 200; cadena válida de Let's Encrypt; mismas fechas que antes |
| V8 | HPA y métricas | `kubectl top pods -A`; `kubectl get hpa -A` | Métricas devueltas; HPA sin `FailedGetResourceMetric` sostenido |
| V9 | Humo en staging | Humo de solo lectura con `curl` (login renderiza, `/api/public/info`, página pública de la tienda, una ruta con `%2F`, imagen de Garage). Ver nota abajo | Todo 200/esperado |
| V10 | Prueba de navegador en prod (solo lectura) | Navegador sin sesión: tienda pública y pantalla de login de `xalli.top`. Con sesión solo si **tú** la haces (los agentes no tienen la clave de prod) | Carga completa, sin errores en consola |
| V11 | IP real de cliente | En el log del api de staging, una petición propia debe mostrar tu IP pública y no `10.42.0.1` | IP real |

Nota sobre la suite e2e: `pnpm e2e` (`apps/api/e2e/`) está hecha para Docker Compose: su `global-setup.ts` borra tiendas `e2e-*` y usa la base de datos directamente, y `docs/local-testing.md` dice "No toca staging ni prod". Además `AGENTS.md` prohíbe probar contra staging. Propongo: **correr `pnpm e2e` en Compose** como regresión de la app (no prueba el clúster) y **para el clúster usar el humo de solo lectura V9**. Si quieres la suite e2e completa contra staging, decide expresamente (sección 8).

Criterio para **detenerse** y pasar al rollback (cualquiera):

- V1 falla 10 min después del arranque (nodo no Ready) o `k3s` entra en bucle de reinicios.
- Cualquier pod de `storehub-prod` o Traefik sin Ready pasados 10 min.
- V3: `externalTrafficPolicy` distinto de `Local` o Traefik en CrashLoop.
- V7 con error de TLS o 5xx sostenido más de 5 min.
- Corrupción o error en `state.db` (`journalctl` con errores de kine).
- Se supera el tiempo máximo de ventana (sección 8).

Si todo pasa: esperar 15–30 min de observación (`kubectl get events -A`, logs de Traefik y api) antes del siguiente salto. **No encadenar los 3 saltos sin pausa:** la pausa entre saltos permite decidir y es el momento de rollback más barato.

Particularidades por salto:

- **Salto 1**: aquí cambian Traefik 3.5.1 → 3.7.19 y el chart. Verificar V3 y V11 con atención y la ruta con `%2F`. Si `externalTrafficPolicy` volvió a `Cluster`, la IP del cliente se pierde (límites por IP y auditoría): reaplicar `kubectl apply -f infra/infrastructure/traefik/helmchartconfig.yaml` (con tu OK).
- **Salto 2**: containerd 2.2 → 2.3. Vigilar que los pods con volúmenes `local-path` (Postgres, Garage, Redis) vuelvan; comprobar `psql -c 'select 1'` y `/garage status` en prod.
- **Salto 3**: V4 (CRDs de Gateway API); cert-manager en versión no soportada (si se decidió seguir).

---

## 7. Rollback

k3s no admite bajar de versión sobre el mismo `state.db` (kine y el API server pueden haber migrado el estado). El rollback es **restaurar lo respaldado**; lo que cambie en Kubernetes entre el respaldo y el rollback se pierde (por eso la congelación de despliegues). Los datos de Postgres/Garage viven en los PV y **no** se revierten (no están en `state.db`).

Antes de cada salto, repetir la copia en frío 4.4 con un nombre nuevo (`...-pre-salto2`, etc.), de modo que cada salto tenga su propio punto de retorno. El de salto 1 es el de 4.4.

### 7.1 Rollback de un salto (restaurar el punto anterior)

```bash
B=/root/backups/<carpeta del punto de retorno>
sudo systemctl stop k3s
sudo k3s-killall.sh                       # detiene contenedores (corte total hasta que arranque el k3s viejo)
# binario anterior
sudo cp -a $B/k3s/k3s-v<anterior> /usr/local/bin/k3s
# estado del clúster (los tres archivos juntos; borrar los actuales primero)
sudo rm -f /var/lib/rancher/k3s/server/db/state.db*
sudo cp -a $B/k3s/state.db* /var/lib/rancher/k3s/server/db/
# containerd: metadatos de antes del salto
sudo rm -rf /var/lib/rancher/k3s/agent/containerd/io.containerd.metadata.v1.bolt
sudo cp -a $B/k3s/io.containerd.metadata.v1.bolt /var/lib/rancher/k3s/agent/containerd/
# token y TLS: solo si cambiaron (no deberían)
sudo systemctl start k3s
```
Después ejecutar V1–V8 con el `kubectl` de la versión vieja.

Notas:

- La unidad systemd la reescribe el script de instalación con el mismo contenido; no hace falta restaurarla, pero está en el respaldo.
- Imágenes: el rollback no vuelve a descargar nada (siguen en el almacén de 35 GB).
- **Probar esto es obligatorio en el ensayo (E5)**: no sé si containerd 2.2/2.3 deja sus metadatos en un formato que el 2.1 lee; el respaldo de `meta.db` existe justamente por eso [N].
- Tiempo estimado [N]: 3–6 min de corte total.

### 7.2 Rollback del snapshot de Contabo (último recurso)

Panel de Contabo → snapshot → **Rollback**. Restaura **todo el disco** al momento del snapshot, incluidos Postgres y Garage: se pierden las ventas posteriores. Solo si 7.1 falla, y después de comparar con el respaldo lógico (`pg_dump`) para decidir qué se conserva.

### 7.3 Rollbacks de piezas fuera de k3s

| Pieza | Cómo volver |
|---|---|
| cert-manager (Pulumi) | Fijar `version: v1.15.3` (o el anterior) y `pulumi up -s support`. Los CRDs quedan en la versión nueva (son compatibles hacia atrás en la práctica); **[N] a ensayar en E6** |
| Provider de Pulumi | Revertir el lote en git; `npm ci`; `pulumi preview` debe dar sin cambios |
| `HelmChartConfig` de Traefik | `kubectl apply -f infra/infrastructure/traefik/helmchartconfig.yaml` (o el borrado documentado en el propio archivo) |
| Traefik | No se baja por separado: el chart lo fija k3s. Se vuelve con el rollback 7.1 |

---

## 8. Riesgos, ventana y decisiones

### 8.1 Riesgos ordenados por impacto

1. **Rollback que no funciona** (kine/containerd migran formatos). Impacto: sitio caído más tiempo y posible pérdida de cambios de Kubernetes. Mitigación: ensayo E5, copia de `state.db`, `meta.db`, binario viejo, snapshot de Contabo, y un punto de retorno por salto.
2. **Traefik 3.5.1 → 3.7.19 en el salto 1** (única entrada de prod, 1 réplica). Impacto: caída de entrada, rutas con caracteres codificados, IP del cliente. Mitigación: E2, V3, V7, V11.
3. **Reinicio de todos los pods** (Postgres, Garage, Redis, api, web, worker). Impacto: 3–8 min sin servicio por salto, **cobros Point en curso**. Un cobro aprobado en la terminal es final; el servidor debe registrarlo aunque haya caído un momento. Mitigación: ventana sin ventas (hoy no hay ventas entre 06:00 y 20:00 UTC en los últimos 90 días), comprobar que no hay órdenes Point sin cerrar antes de empezar, y avisar a Xalli de no cobrar con la terminal durante la ventana. **No toco ni limito Point**; solo se pide que no se cobre mientras dura el corte.
4. **cert-manager sin versión soportada en 1.37**, y renovaciones el 26–28 dic. Impacto: si falla la renovación, certificados vencen el 25–27 ene. Mitigación: actualizar cert-manager a 1.21.3 antes, no operar el 24–30 dic, y vigilar `kubectl get certificate -A` y los eventos de cert-manager después de cada salto.
5. **Despliegues concurrentes de otras sesiones** (hoy hay despliegues de prod en curso). Impacto: estado distinto al respaldo, y el rollback los pisa. Mitigación: congelación (8.3).
6. **Traspaso de los CRDs de Gateway API en el salto 3**. Impacto bajo (no hay objetos). Mitigación: V4.
7. **CI y kubeconfig**: certificado de cliente que vence el 2027-01-29; Pulumi CLI sin versión fija; provider viejo con un clúster nuevo. Impacto: despliegues rotos justo después de la actualización. Mitigación: sección 6.0 puntos 2 y 4.
8. **Disco o descargas**: 106 GB libres, imágenes del sistema se bajan de Docker Hub. Impacto bajo si se precargan (6.0 punto 5).
9. **Reinicio por kernel pendiente** acumulado con el salto. Mitigación: hacerlo antes, aparte (6.0 punto 1).

### 8.2 Ventana de mantenimiento propuesta

Con los datos de `sales.created_at` de prod de los últimos 90 días (447 ventas, 111 con Point) [V, consulta agregada de solo lectura, en UTC]:

| Rango UTC | Ventas en 90 días |
|---|---|
| 21:00–05:59 | 446 (casi toda la actividad: 21 h → 5 h) |
| 06:00–17:59 | 0 |
| 18:00–20:59 | 4 |

Si la zona de Xalli es UTC−6 [N, confirmar], la actividad es de 15:00 a 00:00 local y **la franja muerta es de 00:00 a 12:00 local**. Propuesta: **sábado o domingo, 08:00–12:00 hora de Xalli (14:00–18:00 UTC)**, con salto 1 al inicio, pausa de observación de 30 min entre saltos y tiempo de holgura para un rollback. Duración total: 3 h (estimada, la ajusta el ensayo). Si los 3 saltos no caben, se parte en dos ventanas (saltos 1 y 2 una semana; salto 3 y cert-manager otra), siempre fuera del 24–30 dic.

### 8.3 Congelación de despliegues

Mientras dura la actualización (desde S0 hasta el fin de la observación del último salto), **tienes que avisar a las demás sesiones**: Kimi y las sesiones de `storehub`, `storehub-cliente`, `storehub-compose`, `storehub-entregar`, `storehub-hotfix` y `storehub-precompile` (todas despliegan al mismo nodo; existen estos worktrees [V]). Pedirles: ningún push a `main`, ningún tag `v*`, ningún `pulumi up` ni `kubectl` que cambie algo. Un push a `main` dispara el CI, que ejecuta `pulumi up` sobre staging **durante** la ventana. Un hotfix a prod queda en espera hasta terminar o hasta el rollback.

### 8.4 Decisiones que necesito de ti

1. ¿**Hasta dónde llegar**: 1.37.3 con cert-manager 1.21.3 (sin soporte oficial para 1.37) o detenerse en 1.36.7 hasta que salga cert-manager 1.22? (Mi recomendación: ensayar 1.37 con 1.21.3; decidir con el resultado.)
2. ¿Saltarse 1.34.13 (menos caídas) o pasar por ella? (Recomiendo saltarla.)
3. ¿Autorizas el **ensayo en una VM amd64 desechable** (costo de unos centavos por hora) y con qué proveedor? ¿Con datos de staging solamente (recomendado) o también el `state.db` de prod sin pods?
4. ¿Autorizas el **reinicio por kernel** y los parches `apt` antes de la ventana?
5. Zona horaria y horario real de Xalli; día y hora de la ventana; ¿quién avisa a Xalli y a las demás sesiones?
6. ¿Copia en frío de `storage/` con `k3s-killall.sh` (corte total de 2–3 min extra) o basta con los volcados lógicos (mi recomendación) más el snapshot de Contabo?
7. ¿El snapshot de Contabo lo haces tú desde el panel antes de la ventana? ¿Cuántos snapshots permite el plan?
8. Pruebas contra staging: ¿solo humo de solo lectura (recomendado) o la suite e2e completa (rompe la regla de `AGENTS.md`)? ¿Quién hace la prueba de navegador con sesión en prod?
9. ¿Subimos el provider `@pulumi/kubernetes`, el CLI fijo y `npm ci` en un lote aparte antes de empezar? ¿Y el certificado del secreto `KUBECONFIG` de GitHub lo renuevas tú?
10. ¿Limpiamos después los huérfanos (PVC de Vault en `default`, Ingress `minio-public`, ClusterIssuer `letsencrypt-dns` sin webhook)? Solo recomendación, fuera de este alcance.

---

## 9. Qué quedó verificado y qué no

**Verificado [V]**: versión y estado del nodo; datastore SQLite en uso; configuración y unidad de k3s; versiones de todos los componentes; HelmCharts de k3s y `HelmChartConfig`; Certificates (fechas); PDB/HPA/PVC/PV; manifiestos de Pulumi (leídos); cgroup v2; certificados de k3s y del kubeconfig local; kubent y pluto sin hallazgos; releases de k3s, notas por salto; notas de Kubernetes 1.35–1.37; compatibilidad de cert-manager; documentación de Traefik; render local de los charts 40.0.0 y 42.4.1 con nuestros valores; ventas por hora en prod; snapshots de Contabo según su ayuda.

**No verificado [N]**: cualquier tiempo de caída; que `systemctl stop k3s` deje los contenedores vivos; que el kubelet recree o no los pods; que el rollback con `state.db` + `meta.db` funcione; el traspaso de CRDs de Gateway API; cert-manager 1.21 con K8s 1.37; el provider de Pulumi 4.35 contra 1.37; que el secreto de CI sea el mismo kubeconfig; zona horaria de Xalli; límite de snapshots del plan; `pulumi preview` (no lo ejecuté); nombres exactos de archivos de hash/imágenes del release de k3s; ruta exacta del `/health` de la API a través de Ingress.

**Cambios hechos**: ninguno en servidor ni clúster. Descargué `kubent`, `pluto` y charts a `/tmp` en la Mac; este archivo es el único cambio del repo.
