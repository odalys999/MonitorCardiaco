#!/usr/bin/env python3
"""Generate a private Supabase CLI env file without echoing the deletion password."""

import argparse
import base64
import getpass
import hashlib
import os
from pathlib import Path
import secrets
from urllib.parse import urlsplit


def encode(data):
    return base64.b64encode(data).decode("ascii")


def origin(value):
    parsed = urlsplit(value)
    local = parsed.hostname in ("localhost", "127.0.0.1", "::1")
    if (
        parsed.scheme not in (("http", "https") if local else ("https",))
        or not parsed.hostname
        or parsed.username is not None
        or parsed.password is not None
        or parsed.path
        or parsed.query
        or parsed.fragment
    ):
        raise argparse.ArgumentTypeError("Usa solo el origen exacto, sin ruta ni barra final.")
    return value


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("destination", type=Path, help="Archivo nuevo fuera del repositorio")
    parser.add_argument("--origin", action="append", type=origin, default=[])
    parser.add_argument("--password-only", action="store_true", help="Cambia el hash sin regenerar la clave de cifrado")
    args = parser.parse_args()
    if not args.password_only and not args.origin:
        parser.error("Indica al menos un --origin.")
    if not os.isatty(0):
        parser.error("Ejecuta desde una terminal interactiva para introducir la contraseña sin eco.")

    password = getpass.getpass("Contraseña adicional de eliminación: ")
    if not 1 <= len(password) <= 512 or password != getpass.getpass("Confirma la contraseña: "):
        parser.error("Las entradas deben coincidir y contener entre 1 y 512 caracteres.")
    salt = secrets.token_bytes(24)
    cost = 600_000
    digest = hashlib.pbkdf2_hmac("sha256", password.encode(), salt, cost)
    verifier = "$".join(("pbkdf2-sha256", str(cost), encode(salt), encode(digest)))
    values = [f"MONITOR_DELETE_PASSWORD_HASH='{verifier}'"]
    if not args.password_only:
        values += [
            "MONITOR_TOKEN_KEY=" + encode(secrets.token_bytes(32)),
            "MONITOR_ALLOWED_ORIGINS=" + ",".join(args.origin),
        ]

    fd = os.open(args.destination, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as file:
        file.write("\n".join(values) + "\n")
    print("Archivo privado creado. Cárgalo en Supabase y conserva la clave de cifrado en tu gestor de secretos.")


if __name__ == "__main__":
    main()
