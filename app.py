import os
import sys

# --- ENVIRONMENT DETECTION ---
print("--- Bolt Downloader System Startup ---")
ASYNC_MODE = 'threading' 

try:
    import eventlet
    # We still keep socket/dns False to avoid the YouTube DNS resolution error
    eventlet.monkey_patch() 
    ASYNC_MODE = 'eventlet'
    print(f"System: Eventlet detected and loaded. Async Mode set to: {ASYNC_MODE}")
    print("System: Note - Socket/DNS patching disabled to prevent resolution errors.")
except Exception as e:
    import diagnostics as _bolt_diag
    _bolt_diag.exception("BOLT_PY_APP_MODULE_EXC_01", expected=isinstance(e, ModuleNotFoundError))
    ASYNC_MODE = 'threading'
    print(f"System: Eventlet not found or failed to load ({e}).")
    print(f"System: Falling back to standard: {ASYNC_MODE}")

import diagnostics as _bolt_diag
_bolt_diag.install_process_hooks()
_bolt_diag.event("BOLT_PY_APP_STARTUP")

from flask import Flask
from flask_socketio import SocketIO
from py.curl import curl_bp, register_socket_events

try:
    print("System: Initializing Flask application instance...")
    app = Flask(__name__)
    app.config['SECRET_KEY'] = os.environ.get('SECRET_KEY', 'bolt-downloader-secure-key')
    _bolt_diag.install_http_diagnostics(app)

    # Initialize SocketIO
    print(f"System: Initializing SocketIO with async_mode='{ASYNC_MODE}'...")
    socketio = SocketIO(app, cors_allowed_origins="*", async_mode=ASYNC_MODE)

    # Register the Blueprint (Connects routes)
    print("System: Registering 'curl_bp' Blueprint...")
    app.register_blueprint(curl_bp)

    # Register Socket Events (Connects socket logic)
    print("System: Registering SocketIO event handlers...")
    register_socket_events(socketio)
    
    _bolt_diag.event("BOLT_PY_APP_READY")
    print("System: Application setup complete.")

except Exception as e:
    _bolt_diag.exception("BOLT_PY_APP_MODULE_EXC_02", expected=False)
    print(f"CRITICAL ERROR during initialization: {e}")
    sys.exit(1)

if __name__ == "__main__":
    HOST = "0.0.0.0"
    PORT = 5000
    
    print(f"--- Server launching on http://{HOST}:{PORT} ---")
    print(f"--- Mode: {ASYNC_MODE} | Debug: True | Reloader: False ---")
    
    try:
        # FIX: Set use_reloader=False to prevent the WERKZEUG_SERVER_FD KeyError
        # We keep debug=True for logs, but disable the reloader which causes the crash
        socketio.run(app, host=HOST, port=PORT, debug=True, use_reloader=False)
    except KeyboardInterrupt:
        _bolt_diag.exception("BOLT_PY_APP_MODULE_EXC_03", expected=True)
        print("\nSystem: Shutdown signal received (Ctrl+C).")
    except Exception as e:
        _bolt_diag.exception("BOLT_PY_APP_MODULE_EXC_04", expected=False)
        print(f"\nCRITICAL SERVER ERROR: {e}")
    finally:
        print("--- Server Shutdown Complete ---")
