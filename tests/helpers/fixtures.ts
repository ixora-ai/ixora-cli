// The CLI's own .env: each instance's credential and the default instance.
export const SAMPLE_ENV = `# Instance credentials
SYSTEM_LOCAL_AGENTOS_KEY='ixp_localsigninkeyexample0123456789'
SYSTEM_PROD_AGENTOS_KEY='agno_pat_prodtokenexample0123456789'

# Default instance
IXORA_DEFAULT_INSTANCE='local'
`;

export const SAMPLE_SYSTEMS_YAML = `# yaml-language-server: $schema=
# Ixora Systems Configuration
systems:
  - id: default
    name: 'myibmi.example.com'
    url: 'http://localhost:8000'
  - id: dev
    name: 'Development'
    url: 'https://dev.example.com'
  - id: prod
    name: 'Production'
    url: 'https://prod.example.com'
`;
