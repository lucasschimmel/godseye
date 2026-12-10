pipeline {
  agent { label 'godseye-isolated-node24-bun144 && godseye-linux-userns-node24-bun144' }
  options {
    skipDefaultCheckout(true)
    disableConcurrentBuilds(abortPrevious: true)
    timeout(time: 45, unit: 'MINUTES')
    buildDiscarder(logRotator(numToKeepStr: '30', artifactNumToKeepStr: '10'))
    timestamps()
  }
  // Schedules and SCM polling are defined on the `godseye-platform` job (infra/jenkins/jenkins.yaml),
  // so the manual `godseye-platform-candidate` job never inherits them.
  environment {
    CI = 'true'
    PLAYWRIGHT_BROWSERS_PATH = '0'
    // Sized for the 6 vCPU agent; the other parallel branches share its 6 GiB.
    GODSEYE_VITEST_WORKERS = '4'
  }
  stages {
    stage('Checkout trusted source') {
      steps {
        deleteDir()
        checkout scm
        sh 'node --version && test "$(bun --version)" = "1.4.5"'
      }
    }
    stage('Install locked dependencies') {
      steps { sh 'bun install --frozen-lockfile' }
    }
    stage('Install pinned OpenBao laboratory') {
      steps { sh 'bun run bao:install' }
    }
    stage('Static checks and dependency audit') {
      steps {
        sh 'bun run lint && bun run contracts:check && bun run typecheck'
        sh 'bun audit --audit-level=high'
      }
    }
    // The build runs before the parallel branches: some tests rebuild parts of `dist/`.
    stage('Build') {
      steps { sh 'bun run build && bun run build:boards && bun run smoke:built' }
    }
    // Every branch runs to completion so one build reports all failures. They share the workspace and
    // write distinct report files.
    stage('Verification') {
      parallel {
        stage('Unit and integration') {
          steps { sh 'bun run test' }
        }
        stage('Browser journeys') {
          steps {
            sh 'bun run playwright install chromium'
            // One isolated application at a time: the full parallel start-up exhausts the 6 GiB agent.
            // The Boards journeys still run when a console journey fails.
            sh 'status=0; bun run test:e2e:sequential || status=$?; bun run test:e2e:boards || status=$?; exit $status'
          }
        }
        stage('Isolated Linux runsc laboratory') {
          steps {
            sh 'test "$(uname -s)" = "Linux"'
            sh 'bun run runsc:install && bun run test:infra:lab'
            sh 'test -s artifacts/test-results/infra-lab.xml'
          }
        }
      }
    }
    // The native PostgreSQL and recovery laboratories need an Ubuntu 26.04 amd64 agent and live in
    // `Jenkinsfile.ubuntu-labs`; waiting for a label no agent carries stalled the whole pipeline.
  }
  post {
    always {
      script {
        if (fileExists('scripts/ci-report.mjs')) { sh 'node scripts/ci-report.mjs' }
      }
      junit allowEmptyResults: true, testResults: 'artifacts/test-results/*.xml'
      archiveArtifacts allowEmptyArchive: true, artifacts: 'artifacts/test-results/*.xml,artifacts/boards-e2e-results/**,artifacts/playwright-results/**,artifacts/playwright/**,artifacts/ci/**'
      deleteDir()
    }
  }
}
