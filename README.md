# Attachly

Extensión de Chrome que abre los PDF que llegan dentro de adjuntos `.zip` en Gmail, sin guardar el ZIP ni descomprimirlo a mano.

Todo ocurre en tu navegador: el ZIP no se envía a ningún servidor.

## Qué hace

- **En la lista de correos:** agrega un botón rojo «PDF» junto a cada adjunto `.zip`. En la vista compacta aparece al inicio del resumen del correo.
- **Dentro de un correo:** agrega «Ver PDF» sobre la tarjeta del adjunto `.zip`.
- **En el visor de adjuntos de Gmail:** al hacer clic en un PDF de la lista del ZIP, o en el botón «Ver PDF del ZIP», se abre el PDF.
- **Visor completo:** descargar el PDF, imprimir, girar, hacer zoom y abrir el PDF en una pestaña nueva. Los PDF con contraseña piden la clave al abrirlos.
- **Varios archivos:** si el ZIP trae varios PDF, o un ZIP dentro de otro, se elige cuál ver en la barra «En el ZIP». Los demás archivos del ZIP se pueden descargar desde esa misma barra.

### Atajos de teclado

| Tecla | Acción |
| --- | --- |
| `Esc` | Cerrar el visor |
| `Ctrl` + `P` | Imprimir |
| `Ctrl` + `S` | Descargar el PDF |
| `+` / `−` | Acercar / alejar |

En Mac, usa `⌘` en lugar de `Ctrl`.

## Instalación

Attachly todavía no está en la Chrome Web Store; se instala como extensión descomprimida.

1. Descarga el proyecto. Con Git:

   ```bash
   git clone https://github.com/johnbahamon/Attachly.git
   ```

   O sin Git: en esta página, **Code › Download ZIP**, y descomprime el archivo.

2. Deja la carpeta en un lugar fijo (por ejemplo, Documentos). Chrome la usa mientras la extensión esté instalada, así que no la borres ni la muevas.
3. En Chrome abre `chrome://extensions`.
4. Activa **Modo de desarrollador** (arriba a la derecha).
5. Haz clic en **Cargar descomprimida** y elige la carpeta del proyecto (la que contiene `manifest.json`).
6. Recarga la pestaña de Gmail.

Requiere Chrome 110 o posterior.

### Instalar para toda la empresa (Google Workspace)

1. En la Consola de administración de Google habilita la publicación privada: **Dispositivos › Chrome › Apps y extensiones › Usuarios y navegadores › Configuración adicional › Permisos de Chrome Web Store**.
2. Publica la extensión en la Chrome Web Store con visibilidad «Privada» para tu dominio. Requiere una cuenta de desarrollador de Chrome Web Store.
3. En la misma sección de la Consola de administración, agrégala como «Forzar instalación» para los usuarios que la necesiten.

Guía oficial: <https://developer.chrome.com/docs/webstore/cws-enterprise>

## Privacidad

- El ZIP se descarga con la sesión de Gmail que ya tienes abierta y se abre en tu propio navegador. No se envía a ningún servidor.
- La extensión no pide permisos especiales: solo se ejecuta en `mail.google.com`.
- No se conecta con ningún otro sitio: la única comunicación de red es con Gmail, para descargar el adjunto.

## Limitaciones

- Solo archivos `.zip` (no `.rar` ni `.7z`).
- Los ZIP con contraseña no se abren. Los PDF con contraseña sí.
- Cada archivo dentro del ZIP puede pesar hasta 200 MB descomprimido.
- Los ZIP anidados se abren hasta dos niveles de profundidad.
- Funciona en Chrome de escritorio, no en la app de Gmail del celular.
- Si Google cambia el diseño de Gmail, la extensión puede necesitar una actualización.

## Cómo funciona

1. Un script de contenido observa Gmail, detecta los adjuntos `.zip` y agrega los botones.
2. Al hacer clic, descarga el ZIP con la sesión de Gmail y lo pasa a una página de la extensión que se muestra sobre Gmail en un `iframe`.
3. Esa página lee el ZIP con un lector propio basado en `DecompressionStream`, la API nativa del navegador. Admite los métodos *stored* y *deflate*, ZIP64 y nombres en UTF-8 o CP437.
4. El PDF se muestra con [pdf.js](https://mozilla.github.io/pdf.js/).

No hay paso de compilación ni dependencias que instalar: el código se carga tal cual.

### Estructura del proyecto

```
manifest.json     Manifiesto de la extensión (Manifest V3)
content/          Script y estilos que se inyectan en Gmail
  content.js      Detecta adjuntos .zip, agrega los botones y descarga el ZIP
  content.css
viewer/           Página del visor que se abre sobre Gmail
  viewer.html
  viewer.js       Interfaz del visor y manejo de pdf.js
  viewer.css
  zip.js          Lector de ZIP
lib/pdfjs/        pdf.js 6.4.299, con sus licencias
icons/            Iconos de la extensión
LEEME.txt         Instrucciones breves para usuarios finales
```

### Desarrollo

Después de cambiar el código, abre `chrome://extensions`, pulsa el botón de recargar en la tarjeta de Attachly y recarga la pestaña de Gmail.

## Créditos

El PDF se muestra con [pdf.js](https://github.com/mozilla/pdf.js) de Mozilla (licencia Apache 2.0), incluido en `lib/pdfjs` junto con sus licencias.
