# Fase 3 de Monitor Cardíaco

## Arquitectura

El frontend es estático. El SDK oficial de Supabase Auth restaura y renueva la sesión con `persistSession` y `autoRefreshToken`. La Edge Function `monitor` valida el token de usuario con Auth antes de utilizar operaciones privadas. Al restaurar una sesión, el frontend vuelve a pedir los dispositivos, la apariencia y los permisos de la cuenta. Sin Supabase o sin sesión, el registro temporal de dispositivos de la Fase 2 sigue disponible.

Las credenciales de cada dispositivo se cifran en el servidor con AES-256-GCM, un nonce aleatorio y una clave derivada mediante HKDF. La detección de tokens duplicados utiliza un HMAC independiente por cuenta. El token original no se devuelve al navegador. El acceso de cuenta está limitado a sus propios dispositivos y la administración destructiva requiere una inscripción explícita como administrador y su contraseña adicional.

El navegador conserva los tokens de sesión de Supabase Auth y la preferencia de apariencia en almacenamiento local. El perfil y los resultados de consultas se mantienen en memoria. La sesión persistente utiliza los tokens del SDK, sin guardar el correo y la contraseña para autenticar de nuevo. El cierre voluntario elimina la sesión local, sincroniza el cambio entre pestañas y limpia los datos de cuenta en la interfaz. En navegadores que bloquean el almacenamiento persistente, la sesión puede durar solo mientras la página esté abierta. [Sesiones en Supabase Auth](https://supabase.com/docs/guides/auth/sessions)

El sitio estático incluye una distribución local de `@supabase/auth-js` 2.120.0 con `tslib` 2.8.1. El archivo de licencias está en `assets/vendor/supabase-auth-LICENSE.txt`.

| Esquema y recurso | Contenido |
| --- | --- |
| `public.monitor_devices` | UUID, propietario, nombre, identificador de Ubidots, tres etiquetas, estado de configuración y fechas |
| `public.monitor_recent` | Una fila por dispositivo, variable y microsegundo, con el valor escalar en su representación JSON original |
| `public.monitor_blocks` | Metadatos, límites temporales, recuento, tamaños y SHA-256 de cada bloque privado |
| `monitor_private.credentials` | Token cifrado y huella HMAC |
| `monitor_private.series`, `suppressed` | Límite de archivado y marcas para evitar reimportaciones de intervalos retirados |
| `monitor_private.accounts`, `administrators` | Revisión, actividad de ingesta, apariencia y autorización administrativa |
| `monitor_private.deletions`, `delete_attempts`, `audit`, `objects` | Trabajos recuperables, limitación de intentos, auditoría y registro de limpieza |
| Storage `monitor-history` | Binarios GZIP privados, sin URLs públicas ni permisos directos de usuarios |

El esquema público habilita RLS con lectura de filas propias, sin mutaciones directas de usuarios. Las funciones SQL solo se pueden invocar con el rol de servicio. La función Edge mantiene privada la clave de servicio y aplica permisos distintos para usuarios, administradores e ingesta de servidor.

### Acceso privado a Storage

El bucket `monitor-history` es privado y se aprovisiona desde Storage. RLS deniega por defecto las operaciones directas de los clientes cuando ninguna política permisiva les concede acceso. La Edge Function utiliza la clave de servicio únicamente en el servidor. Las solicitudes de historial pasan por la autorización de cuenta y dispositivo de la aplicación. La función no emite URLs firmadas para los archivos.

La migración comprueba que el bucket sea privado y tenga un límite de **8 MiB (8.388.608 bytes)**, que `storage.objects` tenga RLS activo y que los roles cliente carezcan de privilegios para eludirlo. Rechaza cualquier política permisiva de objetos aplicable a `PUBLIC`, `anon`, `authenticated` o un rol al que estos clientes pertenezcan. El control es conservador incluso para políticas escritas para otros buckets. No modifica esas políticas. En un proyecto compartido que necesite políticas permisivas para clientes, utiliza un proyecto dedicado para Monitor Cardíaco.

El historial archivado, el archivado y las eliminaciones se suspenden si cambia la configuración. Este control protege las operaciones del monitor. Supabase aplica las políticas del proyecto a las solicitudes directas, así que es necesario mantener el proyecto libre de políticas permisivas de Storage aplicables a clientes mientras contenga archivos del monitor. [Buckets privados](https://supabase.com/docs/guides/storage/buckets/fundamentals) · [Control de acceso a Storage](https://supabase.com/docs/guides/storage/security/access-control)

### Mediciones y archivado

- El contrato de ingesta usa un lote de hasta 1.000 filas con `variable`, `timestamp` como entero decimal de microsegundos Unix y `value` como texto que representa un escalar JSON. `null` representa un valor ausente. Por ejemplo, un valor numérico conserva sus ceros y su exponente como texto, sin pasar por un número de JavaScript. Se admiten marcas de tiempo de PostgreSQL `bigint` y valores de hasta 4.096 bytes UTF-8.
- La identidad de un registro es `(dispositivo, variable, microsegundos)`. Un reintento idéntico en PostgreSQL se omite y un valor diferente en la misma clave produce un conflicto. El índice de clave primaria ordena cada serie temporal. Los tres canales son independientes.
- El archivado se inicia desde Configuración → Almacenamiento con una cuenta administradora. Cada llamada toma el comienzo de una serie, hasta 1.000 filas anteriores al corte. El binario incluye identificador de dispositivo, variable y versión interna del formato. Utiliza la primera marca de tiempo con ZigZag, deltas varint y longitudes varint para valores UTF-8. GZIP reduce el tamaño sin pérdida.
- Antes de insertar metadatos y retirar el prefijo reciente, el servidor registra la ruta temporal, sube el archivo, vuelve a descargarlo, verifica SHA-256 y compara cada valor y cada hora. PostgreSQL confirma la revisión de la cuenta y realiza en una sola transacción el registro del bloque, el avance del límite de la serie y la retirada del prefijo. Una escritura concurrente obliga a repetir el archivado. Los archivos provisionales fallidos se pueden limpiar una vez vencida su reserva de una hora.
- El límite sellado rechaza lotes que intenten escribir en un intervalo ya archivado, incluso cuando lleguen tarde. Antes de programar un archivado futuro, el origen debe haber confirmado el intervalo que ya no se modificará. Este comportamiento evita un índice duplicado de todos los datos históricos y no descarta en silencio un lote.
- Historial mezcla ambos niveles con paginación por microsegundo, sin partir registros que comparten hora. Las peticiones se cancelan al cambiar filtros o cerrar el historial. El recuento utiliza metadatos para bloques completos y descarga solo bloques que cruzan el límite de fechas. La visualización gráfica usa una aproximación numérica para una variable de la página. La tabla y las exportaciones conservan el valor exacto.
- CSV y XLSX se generan por páginas. XLSX usa un Worker y ZIP incremental con fflate 0.8.2. En navegadores con File System Access la descarga se escribe directamente en el archivo. La descarga por Blob está limitada a 64 MiB y permite reintentar con un intervalo más corto. CSV conserva el valor en los bytes del archivo; impórtalo como texto para impedir la conversión numérica de Excel. En CSV los nombres y las variables se expresan como cadenas JSON reversibles para evitar fórmulas. En XLSX las celdas van como texto explícito. La exportación global recorre dispositivos y grupos de variables, por lo que el archivo queda agrupado por dispositivo y grupo, no ordenado globalmente por hora.
- Las métricas por cuenta incluyen filas recientes, el tamaño de sus filas sin índices ni páginas de PostgreSQL, y los bytes físicos de sus bloques activos comprimidos. El espacio total, la capacidad disponible del proyecto y la transferencia se consultan en el panel de Supabase. Mientras el runtime no disponga de esas métricas, la interfaz indica «No disponible». Los indicadores locales usan como referencia 500 MB de base de datos y 1 GB de archivos. No presuponen disponibilidad ni cuotas dedicadas. El objetivo de 5 GB de transferencia se considera limitando descargas y usando archivos comprimidos.

### Eliminación y recuperación

El administrador revisa un resumen, escribe `ELIMINAR` y proporciona su contraseña adicional. El servidor valida PBKDF2-HMAC-SHA-256 con sal y 600.000 iteraciones. Registra el resultado de autorización sin guardar la contraseña ni los valores de las mediciones y limita a cinco verificaciones en quince minutos por cuenta. El resumen vence en diez minutos y pierde validez si cambia la revisión de los datos. Para un intervalo, el resumen muestra el máximo posible de mediciones archivadas antes de abrir los bloques.

Los cinco modos abarcan todo el historial, el historial de un dispositivo, un intervalo con fin exclusivo, uno o más dispositivos, y el restablecimiento de la cuenta. Se puede reanudar un trabajo autorizado desde Almacenamiento. Cada bloque parcial se reconstruye y verifica antes de publicar su reemplazo. Una transacción reemplaza la referencia y registra el objeto anterior para limpiarlo. Un fallo de Storage conserva el objeto original o deja la limpieza pendiente, según se haya confirmado o no la transacción. La consulta de historial y las escrituras de datos se suspenden mientras se aplica un trabajo. Repetir el mismo paso no aplica dos veces la eliminación. La limpieza procesa hasta 20 archivos por solicitud y espera cinco minutos antes de volver a intentar un archivo reclamado cuyo borrado falló.

Durante un restablecimiento se retiran dispositivos, secretos cifrados, preferencias y registros de la cuenta. Se conservan RLS, la cuenta de Auth, su autorización, la auditoría sin valores y las marcas privadas de supresión para proteger futuras importaciones. Estas marcas vinculan una identidad interna o una huella HMAC no reversible con el origen y el intervalo. La interfaz de la sesión que completa el restablecimiento vuelve al modo automático. Las otras sesiones recuperan la preferencia actual al volver a iniciar sesión.

## Configurar el proyecto existente

1. En el panel de Supabase, copia **Project URL** y la clave pública **Publishable** o **anon**. Esos dos valores son los únicos necesarios para configurar el frontend. Colócalos en `js/supabase-config.js` en tu copia de despliegue. Los valores de ejemplo vacíos mantienen la aplicación local sin conexión.
2. En **Storage → New bucket**, crea un bucket nuevo llamado `monitor-history`, deja desactivada la opción **Public bucket** y configura un límite de archivo de **8 MiB**. Deja el bucket sin políticas de acceso para usuarios. Si el panel no admite el tamaño exacto, una sesión de servidor autorizada puede crear el bucket mediante el SDK oficial con `supabase.storage.createBucket('monitor-history', { public: false, fileSizeLimit: 8388608 })`. [Creación de buckets](https://supabase.com/docs/guides/storage/buckets/creating-buckets) · [Esquema de Storage](https://supabase.com/docs/guides/storage/schema/design)

   En **SQL Editor**, pega y ejecuta completa la migración `supabase/migrations/202612080001_monitor_storage.sql`. Si la comprobación de Storage falla, la transacción no instala la infraestructura. Después ejecuta `docs/verificar-storage-fase-3.sql`. Espera un diagnóstico vacío, RLS activo para las tres tablas públicas y acceso de ejecución a las RPC solo para `service_role` entre los roles comprobados.

   Este flujo sustituye los dos SQL de instalación preparados anteriormente con la política restrictiva. SQL Editor aplica la migración sin registrar su versión en el historial de Supabase CLI. Documenta la aplicación manual para conciliar el historial antes de futuras migraciones por CLI.

   En un entorno con acceso PostgreSQL, puedes usar la [CLI de Supabase](https://supabase.com/docs/guides/cli/getting-started) tras crear el bucket, en lugar de ejecutar el mismo archivo desde SQL Editor:

   ```sh
   supabase link --project-ref TU_REFERENCIA_DE_PROYECTO
   supabase db push --dry-run
   supabase db push
   ```

   Verifica en el ensayo que solo se aplican las migraciones esperadas. La migración crea los recursos de la aplicación y comprueba el bucket aprovisionado desde Storage. La referencia sale de la URL del proyecto.
3. En **Authentication → Users**, crea o identifica las cuentas que se pueden autorizar. Usa la confirmación y las políticas de alta apropiadas para tu proyecto. Registra solo la UUID de la cuenta administradora, obtenida en ese panel, ejecutando en el SQL Editor:

   ```sql
   insert into monitor_private.administrators(owner_id)
   values ('UUID_DE_LA_CUENTA_ADMINISTRADORA')
   on conflict do nothing;
   ```

4. Crea los secretos desde tu terminal. Usa como origen el esquema y dominio de la página con puerto si aplica. Para una página en GitHub Pages, el origen no incluye la ruta del repositorio. El script solicita tu contraseña de eliminación de forma enmascarada y escribe únicamente su hash y la configuración del servidor en un archivo nuevo fuera del repositorio.

   ```sh
   python3 scripts/monitor-secrets.py /ruta/privada/monitor.env --origin https://tu-dominio.example
   ```

   Carga `MONITOR_TOKEN_KEY`, `MONITOR_DELETE_PASSWORD_HASH` y `MONITOR_ALLOWED_ORIGINS` desde **Edge Functions → Secrets**. Tras autorizar el despliegue, la función `monitor` puede empaquetarse por HTTPS desde la API de administración, con el token protegido y permiso `edge_functions_write`. El script `preparar-monitor-https.py` del paquete de despliegue anterior sigue siendo válido y toma los módulos de la copia de trabajo indicada mediante `--repo`. [API de despliegue](https://supabase.com/docs/reference/api/v1-deploy-a-function)

   El despliegue permite distintos formatos de JWT de Supabase porque la función verifica el token directamente con Auth. La plataforma proporciona `SUPABASE_URL`, `SUPABASE_ANON_KEY` y `SUPABASE_SERVICE_ROLE_KEY` dentro de la función. Guarda `MONITOR_TOKEN_KEY` en el gestor de secretos y conserva la misma clave para recuperar tokens cifrados. Para cambiar solo la contraseña adicional, vuelve a ejecutar el script con un archivo nuevo y `--password-only`. La ingesta por lotes queda deshabilitada hasta que se configure un `MONITOR_INGEST_KEY` de servidor de al menos 32 caracteres. No se requiere para el uso de esta fase. Nunca lo añadas al frontend.
5. Sirve la web con `python3 -m http.server 3103`. Si este es el origen de prueba, configura también `--origin http://localhost:3103` y abre esa dirección en el navegador. En **Configuración → Almacenamiento**, inicia sesión y comprueba la recuperación de dispositivos y el rol de una cuenta de pruebas. Antes de usar datos reales, archiva un registro de prueba y comprueba que una sesión autorizada lo puede recuperar a través de `monitor`. Comprueba también que una segunda cuenta no puede consultarlo y que las peticiones directas a Storage, tanto anónimas como con el JWT de un usuario, no pueden listar sus objetos, subir archivos, leer una ruta conocida ni crear una URL firmada para ella. Usa solo datos y cuentas de prueba.

La integración real con Ubidots, el archivado programado y el despliegue del frontend quedan fuera de esta fase. Solo se necesitan la URL y la clave pública para configurar el navegador. La contraseña de eliminación se configura en tu terminal y no se comparte por chat.

## Verificación reproducible

```sh
npm ci --prefix tests
npm test --prefix tests
npm run benchmark --prefix tests
CHROMIUM_PATH=/usr/bin/chromium npm run browser --prefix tests
```

Las pruebas ejecutan la migración con PostgreSQL WASM (PGlite), la función Edge con la misma lógica que se despliega y dobles aislados para Auth, la API REST y Storage. Las comprobaciones de navegador usan Chromium y perfiles emulados. Definir `MONITOR_CAPTURES` dirige allí las capturas. El script de navegador usa Python 3 para validar el contenido de CSV y el paquete OpenXML de XLSX.

El benchmark de una ejecución en Linux con Node 24.22.3 procesó 120.000 registros sintéticos en 120 bloques, con igualdad exacta después de la recuperación en ambos formatos. Las mediciones son acumuladas en ese proceso e incluyen la API de compresión y la conversión de los bloques, sin red ni persistencia.

| Medición | Resultado |
| --- | ---: |
| JSON original | 8.094.986 bytes |
| Binario antes de comprimir | 3.161.426 bytes |
| JSON + GZIP | 2.171.762 bytes |
| Binario + GZIP | 1.771.411 bytes |
| Ahorro respecto de JSON | 78,12 % |
| Ahorro adicional respecto de JSON + GZIP | 18,43 % |
| Codificación binaria | 186 ms |
| Compresión binaria / JSON | 129 ms / 299 ms |
| Recuperación binaria / JSON | 218 ms / 132 ms |
| Pico RSS de todo el benchmark | 90,3 MiB |

La codificación binaria con deltas aporta ahorro medible frente a GZIP aplicado al JSON, a costa de más tiempo de recuperación en este conjunto. Se eligió GZIP por su disponibilidad nativa. Zstandard no se midió. El resultado no representa una medición en una instancia de Supabase ni garantiza idéntico rendimiento para otras señales.

## Archivos de implementación

- **Modificados:** `.gitignore`, `index.html`, `js/app.js`, `js/devices.js`, `js/settings.js` y `js/theme.js`.
- **Nuevos en el frontend:** `css/storage.css`, `js/cloud.js`, `js/history.js`, `js/storage-view.js`, `js/export.js`, `js/xlsx-worker.js`, `js/supabase-config.js` y la distribución con licencia de fflate en `assets/vendor/`.
- **Nuevos en el servidor:** migración en `supabase/migrations/`, configuración `supabase/config.toml`, y entrada, lógica de almacenamiento, códec y cifrado en `supabase/functions/monitor/`.
- **Apoyo:** `scripts/monitor-secrets.py`, este informe y las pruebas, el entorno aislado y el benchmark en `tests/`. Las capturas se generan fuera del repositorio.
