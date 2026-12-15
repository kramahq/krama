`test-cert.pem` and `test-key.pem` are a self-signed certificate for `localhost` and `127.0.0.1` (valid for 100 years) and
its key. They exist only so the tests can check that a runner trusts a private certificate authority it is given, and
that it refuses one it is not. They protect nothing.
