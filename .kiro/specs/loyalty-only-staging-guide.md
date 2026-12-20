# Instructivo: crear `lealtad-demo` (solo Lealtad) en staging

Para Fernando. Hazlo después de que la rama esté desplegada en staging.

## 1. Crear la tienda
1. Abre `https://storehub-staging.barreramelchorf.top/platform` e ingresa con la clave de plataforma de staging.
2. Clic en **+ Nuevo tenant** y llena:
   - Nombre del negocio: `Lealtad Demo`
   - Slug: `lealtad-demo`
   - Giro: el que quieras (Cafetería)
   - Email del admin: un correo tuyo (ej. `admin@lealtad-demo.invalid`)
   - Usuario del administrador: déjalo en `admin` (o el que quieras: 3 a 32 caracteres, letras sin acentos, números, `.`, `-` o `_`, sin `@`)
   - Contraseña del admin: una temporal de 8+ caracteres (el sistema la pedirá cambiar al primer ingreso)
   - **Productos contratados:** marca **solo "Lealtad (Wallet)"**. No marques POS.
   - Para probar todos los tipos de tarjeta, marca también "Add-on: Tipos de tarjeta" (y "Múltiples programas" si quieres).
3. **Crear tenant**. Debe salir el aviso verde "Tienda creada (Solo Lealtad)" (con el correo y el usuario con los que entra el dueño) y, en la tabla, la columna Productos dice **Solo Lealtad**.

## 2. Entrar como dueño
1. `https://storehub-staging.barreramelchorf.top/t/lealtad-demo/admin/login`
2. Entra con el **correo o con el usuario** (`admin`; los dos sirven) y la contraseña temporal. El usuario no distingue mayúsculas. Te pide una contraseña nueva; luego caes en **Lealtad**.
3. El menú debe traer **solo**: Lealtad, Usuarios, Auditoría, Configuración (y Mi perfil). Si ves Punto de Venta, Ventas, Inventario, Analytics, Aprobaciones o Documentos, avísame. (Documentos son PDF de POS; si `lealtad-demo` ya existía, también se le oculta.)

## 3. Qué probar (en celular y en computadora)
1. **Configuración:** sube el logo, cambia colores, guarda. No debe haber módulos de POS ni pagos en línea.
2. **Lealtad → Programa → + Nuevo programa:** crea uno (ej. meta 5 sellos, premio "Café gratis"). Con el add-on de tipos, prueba también regalo, cashback, cupón y descuento.
3. En la lista del programa: **Página de registro** y **🖨 Cartel con QR** (imprime o comparte).
4. **Cliente:** abre `https://storehub-staging.barreramelchorf.top/t/lealtad-demo` desde otro celular. Debe llevarte directo al registro. Inscríbete con un correo tuyo y agrega la tarjeta a Wallet. Revisa que no diga nada de ventas, tickets o POS.
5. **Usuarios:** crea un usuario con rol **cajero**. Entra con él: solo ve Lealtad (Escáner y Tarjetas).
6. **Cajero:** Escáner → busca al cliente por nombre → "Registrar visita". Escanea el QR de la tarjeta desde otro celular y completa los sellos; canjea el premio.
7. **Lealtad → Campañas:** envía una oferta. **Programa → Avisos:** revisa los textos por defecto.
8. **Subir de plan (opcional):** en el panel de plataforma, Editar → marca "Punto de venta (POS)" → Guardar. El menú del cliente gana POS, Ventas, etc. Para volver: desmarca POS y confirma "Quitar POS" (no borra nada).

## 4. Qué NO se prueba aquí
Wallet real depende de los certificados de staging; WhatsApp y dominio propio no se configuran en staging (el dominio propio es manual: DNS + `customDomains` en Pulumi).
Al terminar, borra los datos de prueba (la tienda se puede dejar o pedirme que la quite).
