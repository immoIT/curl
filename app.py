import os
import sys

# --- ENVIRONMENT DETECTION ---
print("--- Bolt Downloader System Startup ---")
ASYNC_MODE = 'threading' 

try:
    import eventlet
    eventlet.monkey_patch() 
    ASYNC_MODE = 'eventlet'
    print(f"System: Eventlet detected and loaded. Async Mode set to: {ASYNC_MODE}")
    
except Exception as e:
    ASYNC_MODE = 'threading'
    print(f"System: Eventlet unavailable ({type(e).__name__}).")
    print(f"System: Falling back to standard: {ASYNC_MODE}")

from flask import Flask
from flask_socketio import SocketIO
from py.diagnostics import logger
from py.curl import curl_bp, register_socket_events

try:
    logger.info("application_start mode=%s", ASYNC_MODE)
    app = Flask(__name__)
    app.config['SECRET_KEY'] = os.environ.get('SECRET_KEY', 'bolt-downloader-secure-key')

    # Initialize SocketIO
    print(f"System: Initializing SocketIO with async_mode='{ASYNC_MODE}'...")
    socketio = SocketIO(app, cors_allowed_origins="*", async_mode=ASYNC_MODE)

    # Register the Blueprint (Connects routes)
    print("System: Registering 'curl_bp' Blueprint...")
    app.register_blueprint(curl_bp)

    # Register Socket Events (Connects socket logic)
    print("System: Registering SocketIO event handlers...")
    register_socket_events(socketio)
    
    logger.info("application_ready routes=%s", len(app.url_map._rules))

except Exception as e:
    logger.exception("application_init_failed")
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
        print("\nSystem: Shutdown signal received (Ctrl+C).")
    except Exception as e:
        logger.exception("server_failed")
    finally:
        logger.info("server_shutdown")
