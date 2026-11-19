export const SAMPLE_ENV = `# Model provider
IXORA_AGENT_MODEL='anthropic:claude-sonnet-4-6'
IXORA_TEAM_MODEL='anthropic:claude-haiku-4-5'
ANTHROPIC_API_KEY='sk-ant-api03-test1234567890'

# Deployment
IXORA_PROFILE='full'
IXORA_VERSION='latest'
DB_PASS='3f9c0d7e5b1a4c2d8e6f0a9b'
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
