/**
 * Mock Data for Phase 7 - MLOps & Model Lifecycle Management
 *
 * Includes:
 * - Model versions
 * - Model experiments
 * - Model deployments
 * - A/B experiments
 * - Experiment results
 * - Model rollbacks
 */

// ============================================================================
// Model Versions
// ============================================================================

export interface ModelVersion {
  version_id: string;
  model_id: string;
  version_number: string;
  version_tag: 'stable' | 'beta' | 'experimental';
  status: 'DEVELOPMENT' | 'STAGING' | 'PRODUCTION' | 'ARCHIVED' | 'DEPRECATED';
  model_uri: string;
  model_format: 'PYTORCH' | 'TENSORFLOW' | 'ONNX' | 'HUGGINGFACE';
  model_size_bytes: number;
  framework_version: string;
  python_version: string;
  hyperparameters: {
    learning_rate?: number;
    batch_size?: number;
    epochs?: number;
    optimizer?: string;
    [key: string]: any;
  };
  training_metrics: {
    accuracy?: number;
    loss?: number;
    f1_score?: number;
    precision?: number;
    recall?: number;
    [key: string]: any;
  };
  validation_metrics: {
    val_accuracy?: number;
    val_loss?: number;
    val_f1_score?: number;
    [key: string]: any;
  };
  parent_version_id?: string;
  deployed_at?: string;
  created_by: string;
  created_at: string;
}

export const mockModelVersions: ModelVersion[] = [
  {
    version_id: 'ver-001',
    model_id: 'model-mistral-7b',
    version_number: '1.0.0',
    version_tag: 'stable',
    status: 'PRODUCTION',
    model_uri: 's3://models/mistral-7b/v1.0.0/model.safetensors',
    model_format: 'PYTORCH',
    model_size_bytes: 14316517376,
    framework_version: 'torch==2.0.1',
    python_version: '3.10',
    hyperparameters: {
      learning_rate: 0.0001,
      batch_size: 32,
      epochs: 10,
      optimizer: 'AdamW',
      warmup_steps: 1000
    },
    training_metrics: {
      accuracy: 0.892,
      loss: 0.342,
      f1_score: 0.885,
      precision: 0.890,
      recall: 0.880
    },
    validation_metrics: {
      val_accuracy: 0.878,
      val_loss: 0.398,
      val_f1_score: 0.872
    },
    deployed_at: '2026-05-15T10:00:00Z',
    created_by: 'mlops-team',
    created_at: '2026-05-10T08:00:00Z'
  },
  {
    version_id: 'ver-002',
    model_id: 'model-mistral-7b',
    version_number: '1.1.0',
    version_tag: 'stable',
    status: 'PRODUCTION',
    model_uri: 's3://models/mistral-7b/v1.1.0/model.safetensors',
    model_format: 'PYTORCH',
    model_size_bytes: 14320845824,
    framework_version: 'torch==2.0.1',
    python_version: '3.10',
    hyperparameters: {
      learning_rate: 0.00008,
      batch_size: 32,
      epochs: 12,
      optimizer: 'AdamW',
      warmup_steps: 1500
    },
    training_metrics: {
      accuracy: 0.905,
      loss: 0.298,
      f1_score: 0.901,
      precision: 0.908,
      recall: 0.894
    },
    validation_metrics: {
      val_accuracy: 0.895,
      val_loss: 0.352,
      val_f1_score: 0.890
    },
    parent_version_id: 'ver-001',
    deployed_at: '2026-06-05T14:30:00Z',
    created_by: 'mlops-team',
    created_at: '2026-06-01T09:00:00Z'
  },
  {
    version_id: 'ver-003',
    model_id: 'model-mistral-7b',
    version_number: '2.0.0',
    version_tag: 'beta',
    status: 'STAGING',
    model_uri: 's3://models/mistral-7b/v2.0.0/model.safetensors',
    model_format: 'PYTORCH',
    model_size_bytes: 14425169920,
    framework_version: 'torch==2.1.0',
    python_version: '3.11',
    hyperparameters: {
      learning_rate: 0.00005,
      batch_size: 64,
      epochs: 15,
      optimizer: 'AdamW',
      warmup_steps: 2000,
      weight_decay: 0.01
    },
    training_metrics: {
      accuracy: 0.918,
      loss: 0.245,
      f1_score: 0.915,
      precision: 0.922,
      recall: 0.908
    },
    validation_metrics: {
      val_accuracy: 0.908,
      val_loss: 0.298,
      val_f1_score: 0.905
    },
    parent_version_id: 'ver-002',
    created_by: 'mlops-team',
    created_at: '2026-06-10T11:00:00Z'
  },
  {
    version_id: 'ver-004',
    model_id: 'model-bert-base',
    version_number: '1.0.0',
    version_tag: 'stable',
    status: 'PRODUCTION',
    model_uri: 's3://models/bert-base/v1.0.0/model.bin',
    model_format: 'HUGGINGFACE',
    model_size_bytes: 438340096,
    framework_version: 'transformers==4.30.0',
    python_version: '3.10',
    hyperparameters: {
      learning_rate: 0.00002,
      batch_size: 16,
      epochs: 5,
      optimizer: 'Adam',
      max_seq_length: 512
    },
    training_metrics: {
      accuracy: 0.945,
      loss: 0.182,
      f1_score: 0.942,
      precision: 0.948,
      recall: 0.936
    },
    validation_metrics: {
      val_accuracy: 0.932,
      val_loss: 0.225,
      val_f1_score: 0.928
    },
    deployed_at: '2026-04-20T12:00:00Z',
    created_by: 'ml-research',
    created_at: '2026-04-15T10:00:00Z'
  },
  {
    version_id: 'ver-005',
    model_id: 'model-llama-13b',
    version_number: '1.0.0',
    version_tag: 'stable',
    status: 'PRODUCTION',
    model_uri: 's3://models/llama-13b/v1.0.0/model.safetensors',
    model_format: 'PYTORCH',
    model_size_bytes: 26037862400,
    framework_version: 'torch==2.0.1',
    python_version: '3.10',
    hyperparameters: {
      learning_rate: 0.00003,
      batch_size: 16,
      epochs: 8,
      optimizer: 'AdamW',
      gradient_checkpointing: true
    },
    training_metrics: {
      accuracy: 0.912,
      loss: 0.278,
      f1_score: 0.908,
      precision: 0.915,
      recall: 0.901
    },
    validation_metrics: {
      val_accuracy: 0.898,
      val_loss: 0.325,
      val_f1_score: 0.893
    },
    deployed_at: '2026-05-25T16:00:00Z',
    created_by: 'mlops-team',
    created_at: '2026-05-20T14:00:00Z'
  },
  {
    version_id: 'ver-006',
    model_id: 'model-resnet-50',
    version_number: '3.2.1',
    version_tag: 'stable',
    status: 'PRODUCTION',
    model_uri: 's3://models/resnet-50/v3.2.1/model.h5',
    model_format: 'TENSORFLOW',
    model_size_bytes: 102502400,
    framework_version: 'tensorflow==2.13.0',
    python_version: '3.10',
    hyperparameters: {
      learning_rate: 0.001,
      batch_size: 64,
      epochs: 50,
      optimizer: 'SGD',
      momentum: 0.9
    },
    training_metrics: {
      accuracy: 0.768,
      loss: 0.654,
      f1_score: 0.762,
      precision: 0.771,
      recall: 0.753
    },
    validation_metrics: {
      val_accuracy: 0.755,
      val_loss: 0.698,
      val_f1_score: 0.748
    },
    deployed_at: '2026-03-10T09:00:00Z',
    created_by: 'cv-team',
    created_at: '2026-03-05T08:00:00Z'
  },
  {
    version_id: 'ver-007',
    model_id: 'model-mistral-7b',
    version_number: '2.1.0-rc1',
    version_tag: 'experimental',
    status: 'DEVELOPMENT',
    model_uri: 's3://models/mistral-7b/v2.1.0-rc1/model.safetensors',
    model_format: 'PYTORCH',
    model_size_bytes: 14530576384,
    framework_version: 'torch==2.1.0',
    python_version: '3.11',
    hyperparameters: {
      learning_rate: 0.00004,
      batch_size: 128,
      epochs: 20,
      optimizer: 'AdamW',
      warmup_steps: 3000,
      weight_decay: 0.02,
      dropout: 0.1
    },
    training_metrics: {
      accuracy: 0.925,
      loss: 0.218,
      f1_score: 0.923,
      precision: 0.928,
      recall: 0.918
    },
    validation_metrics: {
      val_accuracy: 0.912,
      val_loss: 0.275,
      val_f1_score: 0.910
    },
    parent_version_id: 'ver-003',
    created_by: 'mlops-team',
    created_at: '2026-06-12T15:00:00Z'
  },
  {
    version_id: 'ver-008',
    model_id: 'model-gpt-neo-2.7b',
    version_number: '1.0.0',
    version_tag: 'stable',
    status: 'ARCHIVED',
    model_uri: 's3://models/gpt-neo-2.7b/v1.0.0/model.bin',
    model_format: 'HUGGINGFACE',
    model_size_bytes: 5436338176,
    framework_version: 'transformers==4.28.0',
    python_version: '3.9',
    hyperparameters: {
      learning_rate: 0.00005,
      batch_size: 8,
      epochs: 3,
      optimizer: 'AdamW'
    },
    training_metrics: {
      accuracy: 0.835,
      loss: 0.478,
      f1_score: 0.828,
      precision: 0.842,
      recall: 0.814
    },
    validation_metrics: {
      val_accuracy: 0.818,
      val_loss: 0.532,
      val_f1_score: 0.810
    },
    deployed_at: '2026-01-15T10:00:00Z',
    created_by: 'ml-research',
    created_at: '2026-01-10T08:00:00Z'
  },
  {
    version_id: 'ver-009',
    model_id: 'model-yolo-v8',
    version_number: '8.0.2',
    version_tag: 'stable',
    status: 'PRODUCTION',
    model_uri: 's3://models/yolo-v8/v8.0.2/model.pt',
    model_format: 'PYTORCH',
    model_size_bytes: 52428800,
    framework_version: 'torch==2.0.1',
    python_version: '3.10',
    hyperparameters: {
      learning_rate: 0.01,
      batch_size: 16,
      epochs: 100,
      optimizer: 'SGD',
      momentum: 0.937,
      weight_decay: 0.0005
    },
    training_metrics: {
      accuracy: 0.892,
      loss: 0.325,
      f1_score: 0.885,
      precision: 0.895,
      recall: 0.875
    },
    validation_metrics: {
      val_accuracy: 0.878,
      val_loss: 0.368,
      val_f1_score: 0.870
    },
    deployed_at: '2026-05-01T11:00:00Z',
    created_by: 'cv-team',
    created_at: '2026-04-25T09:00:00Z'
  },
  {
    version_id: 'ver-010',
    model_id: 'model-bert-base',
    version_number: '0.9.0',
    version_tag: 'stable',
    status: 'DEPRECATED',
    model_uri: 's3://models/bert-base/v0.9.0/model.bin',
    model_format: 'HUGGINGFACE',
    model_size_bytes: 438102016,
    framework_version: 'transformers==4.25.0',
    python_version: '3.9',
    hyperparameters: {
      learning_rate: 0.00003,
      batch_size: 16,
      epochs: 4,
      optimizer: 'Adam'
    },
    training_metrics: {
      accuracy: 0.928,
      loss: 0.215,
      f1_score: 0.924,
      precision: 0.932,
      recall: 0.916
    },
    validation_metrics: {
      val_accuracy: 0.915,
      val_loss: 0.268,
      val_f1_score: 0.910
    },
    deployed_at: '2026-02-10T10:00:00Z',
    created_by: 'ml-research',
    created_at: '2026-02-05T08:00:00Z'
  }
];

// ============================================================================
// Model Experiments
// ============================================================================

export interface ModelExperiment {
  experiment_id: string;
  name: string;
  description: string;
  model_type: string;
  dataset_name: string;
  hyperparameters: Record<string, any>;
  metrics: Record<string, any>;
  artifacts: {
    model_path?: string;
    logs_path?: string;
    checkpoints_path?: string;
    tensorboard_path?: string;
    [key: string]: any;
  };
  status: 'DRAFT' | 'RUNNING' | 'COMPLETED' | 'FAILED';
  parent_experiment_id?: string;
  created_at: string;
  updated_at: string;
}

export const mockModelExperiments: ModelExperiment[] = [
  {
    experiment_id: 'exp-001',
    name: 'Mistral-7B Fine-tuning on Policy Documents',
    description: 'Fine-tune Mistral-7B on sovereign AI policy documents with increased context length',
    model_type: 'transformer',
    dataset_name: 'policy-corpus-v2',
    hyperparameters: {
      learning_rate: 0.00005,
      batch_size: 64,
      epochs: 15,
      optimizer: 'AdamW',
      warmup_steps: 2000,
      weight_decay: 0.01,
      max_seq_length: 4096
    },
    metrics: {
      final_loss: 0.245,
      final_accuracy: 0.918,
      f1_score: 0.915,
      training_time_hours: 48.5,
      gpu_hours: 192
    },
    artifacts: {
      model_path: 's3://experiments/exp-001/final_model',
      logs_path: 's3://experiments/exp-001/logs',
      checkpoints_path: 's3://experiments/exp-001/checkpoints',
      tensorboard_path: 's3://experiments/exp-001/tensorboard'
    },
    status: 'COMPLETED',
    created_at: '2026-06-08T09:00:00Z',
    updated_at: '2026-06-10T11:00:00Z'
  },
  {
    experiment_id: 'exp-002',
    name: 'BERT Multi-task Learning Experiment',
    description: 'Train BERT with multi-task learning for classification and NER',
    model_type: 'bert',
    dataset_name: 'multi-task-corpus',
    hyperparameters: {
      learning_rate: 0.00002,
      batch_size: 32,
      epochs: 10,
      optimizer: 'Adam',
      task_weights: { classification: 0.6, ner: 0.4 }
    },
    metrics: {
      classification_accuracy: 0.942,
      ner_f1_score: 0.885,
      combined_loss: 0.198,
      training_time_hours: 24.2
    },
    artifacts: {
      model_path: 's3://experiments/exp-002/final_model',
      logs_path: 's3://experiments/exp-002/logs',
      checkpoints_path: 's3://experiments/exp-002/checkpoints'
    },
    status: 'COMPLETED',
    created_at: '2026-05-20T10:00:00Z',
    updated_at: '2026-05-21T14:15:00Z'
  },
  {
    experiment_id: 'exp-003',
    name: 'ResNet-50 Transfer Learning on Satellite Imagery',
    description: 'Fine-tune ResNet-50 on satellite imagery for object detection',
    model_type: 'cnn',
    dataset_name: 'satellite-imagenet',
    hyperparameters: {
      learning_rate: 0.0001,
      batch_size: 64,
      epochs: 30,
      optimizer: 'SGD',
      momentum: 0.9,
      freeze_layers: 40
    },
    metrics: {
      accuracy: 0.825,
      map_score: 0.782,
      precision: 0.830,
      recall: 0.795,
      training_time_hours: 12.8
    },
    artifacts: {
      model_path: 's3://experiments/exp-003/final_model',
      logs_path: 's3://experiments/exp-003/logs',
      checkpoints_path: 's3://experiments/exp-003/checkpoints',
      visualization_path: 's3://experiments/exp-003/viz'
    },
    status: 'COMPLETED',
    created_at: '2026-06-01T08:00:00Z',
    updated_at: '2026-06-01T22:45:00Z'
  },
  {
    experiment_id: 'exp-004',
    name: 'LSTM Time Series Forecasting',
    description: 'Train LSTM model for multi-variate time series forecasting',
    model_type: 'lstm',
    dataset_name: 'timeseries-metrics-v1',
    hyperparameters: {
      learning_rate: 0.001,
      batch_size: 128,
      epochs: 50,
      optimizer: 'Adam',
      hidden_size: 256,
      num_layers: 3,
      dropout: 0.2
    },
    metrics: {
      mse: 0.0235,
      mae: 0.108,
      rmse: 0.153,
      r2_score: 0.892,
      training_time_hours: 6.5
    },
    artifacts: {
      model_path: 's3://experiments/exp-004/final_model',
      logs_path: 's3://experiments/exp-004/logs',
      predictions_path: 's3://experiments/exp-004/predictions'
    },
    status: 'COMPLETED',
    created_at: '2026-05-28T11:00:00Z',
    updated_at: '2026-05-28T18:30:00Z'
  },
  {
    experiment_id: 'exp-005',
    name: 'LLaMA-13B Low-Rank Adaptation',
    description: 'Apply LoRA fine-tuning to LLaMA-13B for domain-specific tasks',
    model_type: 'transformer',
    dataset_name: 'domain-corpus-v3',
    hyperparameters: {
      learning_rate: 0.0003,
      batch_size: 8,
      epochs: 5,
      optimizer: 'AdamW',
      lora_rank: 8,
      lora_alpha: 16,
      target_modules: ['q_proj', 'v_proj']
    },
    metrics: {
      perplexity: 12.45,
      loss: 2.52,
      bleu_score: 0.425,
      training_time_hours: 18.2
    },
    artifacts: {
      model_path: 's3://experiments/exp-005/lora_adapters',
      logs_path: 's3://experiments/exp-005/logs',
      checkpoints_path: 's3://experiments/exp-005/checkpoints'
    },
    status: 'RUNNING',
    created_at: '2026-06-12T08:00:00Z',
    updated_at: '2026-06-13T02:15:00Z'
  },
  {
    experiment_id: 'exp-006',
    name: 'Mistral-7B Quantization Study',
    description: 'Evaluate impact of 4-bit quantization on Mistral-7B performance',
    model_type: 'transformer',
    dataset_name: 'benchmark-suite-v1',
    hyperparameters: {
      quantization_method: 'bitsandbytes',
      quantization_bits: 4,
      compute_dtype: 'float16'
    },
    metrics: {
      accuracy_drop: 0.012,
      model_size_reduction: 0.75,
      inference_speedup: 2.3,
      perplexity_increase: 1.18
    },
    artifacts: {
      model_path: 's3://experiments/exp-006/quantized_model',
      benchmark_results: 's3://experiments/exp-006/benchmarks.json',
      logs_path: 's3://experiments/exp-006/logs'
    },
    status: 'COMPLETED',
    created_at: '2026-06-10T14:00:00Z',
    updated_at: '2026-06-10T18:30:00Z'
  },
  {
    experiment_id: 'exp-007',
    name: 'Ensemble Model Architecture',
    description: 'Combine BERT and DistilBERT in ensemble for improved accuracy',
    model_type: 'bert',
    dataset_name: 'classification-corpus-v2',
    hyperparameters: {
      ensemble_method: 'weighted_average',
      model_weights: { bert: 0.6, distilbert: 0.4 },
      voting_strategy: 'soft'
    },
    metrics: {
      ensemble_accuracy: 0.956,
      bert_solo_accuracy: 0.942,
      distilbert_solo_accuracy: 0.938,
      inference_latency_ms: 145
    },
    artifacts: {
      model_path: 's3://experiments/exp-007/ensemble_model',
      logs_path: 's3://experiments/exp-007/logs'
    },
    status: 'COMPLETED',
    created_at: '2026-06-05T10:00:00Z',
    updated_at: '2026-06-05T22:00:00Z'
  },
  {
    experiment_id: 'exp-008',
    name: 'Hyperparameter Sweep - Learning Rate',
    description: 'Grid search over learning rates for Mistral-7B fine-tuning',
    model_type: 'transformer',
    dataset_name: 'policy-corpus-v2',
    hyperparameters: {
      learning_rates: [0.00001, 0.00005, 0.0001, 0.0005],
      batch_size: 32,
      epochs: 5
    },
    metrics: {
      best_lr: 0.00005,
      best_accuracy: 0.918,
      sweep_runs: 4,
      total_training_hours: 96
    },
    artifacts: {
      sweep_results: 's3://experiments/exp-008/sweep_results.json',
      best_model_path: 's3://experiments/exp-008/best_model',
      logs_path: 's3://experiments/exp-008/logs'
    },
    status: 'FAILED',
    parent_experiment_id: 'exp-001',
    created_at: '2026-06-06T09:00:00Z',
    updated_at: '2026-06-07T18:30:00Z'
  }
];

// ============================================================================
// Model Deployments
// ============================================================================

export interface ModelDeployment {
  deployment_id: string;
  version_id: string;
  environment: 'DEVELOPMENT' | 'STAGING' | 'PRODUCTION';
  replicas: number;
  traffic_percentage: number;
  resource_config: {
    cpu: string;
    memory: string;
    gpu?: string;
    gpu_count?: number;
  };
  deployment_strategy: 'BLUE_GREEN' | 'CANARY' | 'ROLLING' | 'RECREATE';
  status: 'PENDING' | 'DEPLOYING' | 'HEALTHY' | 'DEGRADED' | 'FAILED';
  health_status: {
    healthy_replicas: number;
    total_replicas: number;
    last_check: string;
  };
  deployed_at: string;
  updated_at: string;
}

export const mockModelDeployments: ModelDeployment[] = [
  {
    deployment_id: 'deploy-001',
    version_id: 'ver-002',
    environment: 'PRODUCTION',
    replicas: 5,
    traffic_percentage: 85,
    resource_config: {
      cpu: '8 cores',
      memory: '32Gi',
      gpu: 'NVIDIA A100',
      gpu_count: 2
    },
    deployment_strategy: 'CANARY',
    status: 'HEALTHY',
    health_status: {
      healthy_replicas: 5,
      total_replicas: 5,
      last_check: '2026-06-13T02:45:00Z'
    },
    deployed_at: '2026-06-05T14:30:00Z',
    updated_at: '2026-06-13T02:45:00Z'
  },
  {
    deployment_id: 'deploy-002',
    version_id: 'ver-003',
    environment: 'PRODUCTION',
    replicas: 2,
    traffic_percentage: 15,
    resource_config: {
      cpu: '8 cores',
      memory: '32Gi',
      gpu: 'NVIDIA A100',
      gpu_count: 2
    },
    deployment_strategy: 'CANARY',
    status: 'HEALTHY',
    health_status: {
      healthy_replicas: 2,
      total_replicas: 2,
      last_check: '2026-06-13T02:45:00Z'
    },
    deployed_at: '2026-06-12T10:00:00Z',
    updated_at: '2026-06-13T02:45:00Z'
  },
  {
    deployment_id: 'deploy-003',
    version_id: 'ver-004',
    environment: 'PRODUCTION',
    replicas: 8,
    traffic_percentage: 100,
    resource_config: {
      cpu: '4 cores',
      memory: '16Gi'
    },
    deployment_strategy: 'ROLLING',
    status: 'HEALTHY',
    health_status: {
      healthy_replicas: 8,
      total_replicas: 8,
      last_check: '2026-06-13T02:46:00Z'
    },
    deployed_at: '2026-04-20T12:00:00Z',
    updated_at: '2026-06-13T02:46:00Z'
  },
  {
    deployment_id: 'deploy-004',
    version_id: 'ver-005',
    environment: 'PRODUCTION',
    replicas: 3,
    traffic_percentage: 100,
    resource_config: {
      cpu: '16 cores',
      memory: '64Gi',
      gpu: 'NVIDIA A100',
      gpu_count: 4
    },
    deployment_strategy: 'BLUE_GREEN',
    status: 'DEGRADED',
    health_status: {
      healthy_replicas: 2,
      total_replicas: 3,
      last_check: '2026-06-13T02:44:00Z'
    },
    deployed_at: '2026-05-25T16:00:00Z',
    updated_at: '2026-06-13T02:44:00Z'
  },
  {
    deployment_id: 'deploy-005',
    version_id: 'ver-003',
    environment: 'STAGING',
    replicas: 2,
    traffic_percentage: 100,
    resource_config: {
      cpu: '4 cores',
      memory: '16Gi',
      gpu: 'NVIDIA T4',
      gpu_count: 1
    },
    deployment_strategy: 'RECREATE',
    status: 'HEALTHY',
    health_status: {
      healthy_replicas: 2,
      total_replicas: 2,
      last_check: '2026-06-13T02:43:00Z'
    },
    deployed_at: '2026-06-10T15:00:00Z',
    updated_at: '2026-06-13T02:43:00Z'
  },
  {
    deployment_id: 'deploy-006',
    version_id: 'ver-007',
    environment: 'DEVELOPMENT',
    replicas: 1,
    traffic_percentage: 100,
    resource_config: {
      cpu: '4 cores',
      memory: '16Gi',
      gpu: 'NVIDIA T4',
      gpu_count: 1
    },
    deployment_strategy: 'RECREATE',
    status: 'PENDING',
    health_status: {
      healthy_replicas: 0,
      total_replicas: 1,
      last_check: '2026-06-13T02:40:00Z'
    },
    deployed_at: '2026-06-13T02:35:00Z',
    updated_at: '2026-06-13T02:40:00Z'
  }
];

// ============================================================================
// A/B Experiments
// ============================================================================

export interface ABExperiment {
  test_id: string;
  name: string;
  description: string;
  control_version_id: string;
  variant_version_ids: string[];
  traffic_split: Record<string, number>;
  hypothesis: string;
  success_metrics: string[];
  status: 'DRAFT' | 'RUNNING' | 'STOPPED' | 'CONCLUDED';
  started_at?: string;
  stopped_at?: string;
  metadata: {
    duration_days?: number;
    sample_size?: number;
    confidence_level?: number;
    [key: string]: any;
  };
}

export const mockABExperiments: ABExperiment[] = [
  {
    test_id: 'ab-001',
    name: 'Mistral v1.1.0 vs v2.0.0 Performance Test',
    description: 'Compare accuracy and latency between stable v1.1.0 and new v2.0.0',
    control_version_id: 'ver-002',
    variant_version_ids: ['ver-003'],
    traffic_split: {
      control: 85,
      variant_1: 15
    },
    hypothesis: 'v2.0.0 will improve accuracy by >2% with acceptable latency increase',
    success_metrics: ['accuracy', 'latency_p95', 'error_rate'],
    status: 'RUNNING',
    started_at: '2026-06-12T10:00:00Z',
    metadata: {
      duration_days: 7,
      sample_size: 50000,
      confidence_level: 0.95
    }
  },
  {
    test_id: 'ab-002',
    name: 'BERT Model Comparison',
    description: 'Test new multi-task BERT vs baseline BERT',
    control_version_id: 'ver-004',
    variant_version_ids: ['ver-010'],
    traffic_split: {
      control: 70,
      variant_1: 30
    },
    hypothesis: 'Multi-task training improves F1 score by >1.5%',
    success_metrics: ['f1_score', 'precision', 'recall'],
    status: 'CONCLUDED',
    started_at: '2026-05-20T08:00:00Z',
    stopped_at: '2026-05-27T08:00:00Z',
    metadata: {
      duration_days: 7,
      sample_size: 35000,
      confidence_level: 0.95
    }
  },
  {
    test_id: 'ab-003',
    name: 'LLaMA-13B Canary Deployment',
    description: 'Gradual rollout of LLaMA-13B to production traffic',
    control_version_id: 'ver-002',
    variant_version_ids: ['ver-005'],
    traffic_split: {
      control: 90,
      variant_1: 10
    },
    hypothesis: 'LLaMA-13B provides better long-form generation quality',
    success_metrics: ['generation_quality_score', 'latency_p99', 'user_satisfaction'],
    status: 'RUNNING',
    started_at: '2026-06-10T12:00:00Z',
    metadata: {
      duration_days: 14,
      sample_size: 100000,
      confidence_level: 0.99
    }
  },
  {
    test_id: 'ab-004',
    name: 'Three-way Model Comparison',
    description: 'Compare Mistral v1.0, v1.1, and v2.0 on production traffic',
    control_version_id: 'ver-001',
    variant_version_ids: ['ver-002', 'ver-003'],
    traffic_split: {
      control: 50,
      variant_1: 25,
      variant_2: 25
    },
    hypothesis: 'Newer versions show incremental improvements in all metrics',
    success_metrics: ['accuracy', 'latency_ms', 'throughput'],
    status: 'CONCLUDED',
    started_at: '2026-06-01T10:00:00Z',
    stopped_at: '2026-06-08T10:00:00Z',
    metadata: {
      duration_days: 7,
      sample_size: 75000,
      confidence_level: 0.95
    }
  },
  {
    test_id: 'ab-005',
    name: 'Quantized Model Performance',
    description: 'Test 4-bit quantized model against full precision',
    control_version_id: 'ver-002',
    variant_version_ids: ['ver-007'],
    traffic_split: {
      control: 95,
      variant_1: 5
    },
    hypothesis: 'Quantized model maintains >98% accuracy with 2x latency improvement',
    success_metrics: ['accuracy', 'latency_p50', 'cost_per_1k_requests'],
    status: 'DRAFT',
    metadata: {
      duration_days: 3,
      sample_size: 10000,
      confidence_level: 0.90
    }
  }
];

// ============================================================================
// Experiment Results
// ============================================================================

export interface ExperimentResult {
  result_id: string;
  test_id: string;
  version_id: string;
  variant_name: string;
  metric_name: string;
  metric_value: number;
  sample_size: number;
  confidence_interval: {
    lower: number;
    upper: number;
  };
  p_value: number;
  is_statistically_significant: boolean;
  collected_at: string;
}

export const mockExperimentResults: ExperimentResult[] = [
  {
    result_id: 'result-001',
    test_id: 'ab-001',
    version_id: 'ver-002',
    variant_name: 'control',
    metric_name: 'accuracy',
    metric_value: 0.895,
    sample_size: 42500,
    confidence_interval: {
      lower: 0.892,
      upper: 0.898
    },
    p_value: 0.0,
    is_statistically_significant: true,
    collected_at: '2026-06-13T02:00:00Z'
  },
  {
    result_id: 'result-002',
    test_id: 'ab-001',
    version_id: 'ver-003',
    variant_name: 'variant_1',
    metric_name: 'accuracy',
    metric_value: 0.908,
    sample_size: 7500,
    confidence_interval: {
      lower: 0.903,
      upper: 0.913
    },
    p_value: 0.002,
    is_statistically_significant: true,
    collected_at: '2026-06-13T02:00:00Z'
  },
  {
    result_id: 'result-003',
    test_id: 'ab-001',
    version_id: 'ver-002',
    variant_name: 'control',
    metric_name: 'latency_p95',
    metric_value: 1450,
    sample_size: 42500,
    confidence_interval: {
      lower: 1420,
      upper: 1480
    },
    p_value: 0.0,
    is_statistically_significant: true,
    collected_at: '2026-06-13T02:00:00Z'
  },
  {
    result_id: 'result-004',
    test_id: 'ab-001',
    version_id: 'ver-003',
    variant_name: 'variant_1',
    metric_name: 'latency_p95',
    metric_value: 1580,
    sample_size: 7500,
    confidence_interval: {
      lower: 1540,
      upper: 1620
    },
    p_value: 0.012,
    is_statistically_significant: true,
    collected_at: '2026-06-13T02:00:00Z'
  },
  {
    result_id: 'result-005',
    test_id: 'ab-001',
    version_id: 'ver-002',
    variant_name: 'control',
    metric_name: 'error_rate',
    metric_value: 0.018,
    sample_size: 42500,
    confidence_interval: {
      lower: 0.015,
      upper: 0.021
    },
    p_value: 0.0,
    is_statistically_significant: true,
    collected_at: '2026-06-13T02:00:00Z'
  },
  {
    result_id: 'result-006',
    test_id: 'ab-001',
    version_id: 'ver-003',
    variant_name: 'variant_1',
    metric_name: 'error_rate',
    metric_value: 0.012,
    sample_size: 7500,
    confidence_interval: {
      lower: 0.009,
      upper: 0.015
    },
    p_value: 0.045,
    is_statistically_significant: true,
    collected_at: '2026-06-13T02:00:00Z'
  },
  {
    result_id: 'result-007',
    test_id: 'ab-002',
    version_id: 'ver-004',
    variant_name: 'control',
    metric_name: 'f1_score',
    metric_value: 0.942,
    sample_size: 24500,
    confidence_interval: {
      lower: 0.938,
      upper: 0.946
    },
    p_value: 0.0,
    is_statistically_significant: true,
    collected_at: '2026-05-27T08:00:00Z'
  },
  {
    result_id: 'result-008',
    test_id: 'ab-002',
    version_id: 'ver-010',
    variant_name: 'variant_1',
    metric_name: 'f1_score',
    metric_value: 0.928,
    sample_size: 10500,
    confidence_interval: {
      lower: 0.923,
      upper: 0.933
    },
    p_value: 0.001,
    is_statistically_significant: true,
    collected_at: '2026-05-27T08:00:00Z'
  },
  {
    result_id: 'result-009',
    test_id: 'ab-003',
    version_id: 'ver-002',
    variant_name: 'control',
    metric_name: 'generation_quality_score',
    metric_value: 7.8,
    sample_size: 45000,
    confidence_interval: {
      lower: 7.7,
      upper: 7.9
    },
    p_value: 0.0,
    is_statistically_significant: true,
    collected_at: '2026-06-13T02:00:00Z'
  },
  {
    result_id: 'result-010',
    test_id: 'ab-003',
    version_id: 'ver-005',
    variant_name: 'variant_1',
    metric_name: 'generation_quality_score',
    metric_value: 8.4,
    sample_size: 5000,
    confidence_interval: {
      lower: 8.2,
      upper: 8.6
    },
    p_value: 0.003,
    is_statistically_significant: true,
    collected_at: '2026-06-13T02:00:00Z'
  }
];

// ============================================================================
// Model Rollbacks
// ============================================================================

export interface ModelRollback {
  rollback_id: string;
  from_version_id: string;
  to_version_id: string;
  reason: string;
  status: 'INITIATED' | 'IN_PROGRESS' | 'COMPLETED' | 'FAILED';
  initiated_by: string;
  initiated_at: string;
  completed_at?: string;
  rollback_duration_seconds?: number;
}

export const mockModelRollbacks: ModelRollback[] = [
  {
    rollback_id: 'rollback-001',
    from_version_id: 'ver-003',
    to_version_id: 'ver-002',
    reason: 'High error rate detected in production - 2.5% vs baseline 1.8%',
    status: 'COMPLETED',
    initiated_by: 'oncall-engineer',
    initiated_at: '2026-06-11T03:15:00Z',
    completed_at: '2026-06-11T03:22:00Z',
    rollback_duration_seconds: 420
  },
  {
    rollback_id: 'rollback-002',
    from_version_id: 'ver-005',
    to_version_id: 'ver-002',
    reason: 'Performance degradation - P95 latency increased from 1.4s to 2.8s',
    status: 'COMPLETED',
    initiated_by: 'mlops-team',
    initiated_at: '2026-05-26T14:45:00Z',
    completed_at: '2026-05-26T14:53:00Z',
    rollback_duration_seconds: 480
  },
  {
    rollback_id: 'rollback-003',
    from_version_id: 'ver-007',
    to_version_id: 'ver-003',
    reason: 'Bug discovered in quantization causing incorrect predictions on edge cases',
    status: 'COMPLETED',
    initiated_by: 'ml-research',
    initiated_at: '2026-06-12T16:20:00Z',
    completed_at: '2026-06-12T16:26:00Z',
    rollback_duration_seconds: 360
  },
  {
    rollback_id: 'rollback-004',
    from_version_id: 'ver-010',
    to_version_id: 'ver-004',
    reason: 'Memory leak causing OOM errors after 6 hours of continuous operation',
    status: 'COMPLETED',
    initiated_by: 'devops',
    initiated_at: '2026-04-15T22:10:00Z',
    completed_at: '2026-04-15T22:18:00Z',
    rollback_duration_seconds: 480
  }
];
