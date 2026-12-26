import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { InfrastructureStackProps } from '../models/infrastructure';
import { Bucket } from 'aws-cdk-lib/aws-s3';
import { CfnOutput, Duration, RemovalPolicy } from 'aws-cdk-lib';
import { ApiKey, AuthorizationType, BasePathMapping, CognitoUserPoolsAuthorizer, Cors, DomainName, EndpointType, LambdaIntegration, LambdaRestApi, ResponseType, RestApi, Stage, UsagePlan } from 'aws-cdk-lib/aws-apigateway';
import { AccountRecovery, CfnUserPoolGroup, Mfa, OAuthScope, UserPool, UserPoolClientIdentityProvider } from 'aws-cdk-lib/aws-cognito';
import { BaseLambda } from '../src/lambda/lambda-config-base-class';
import { PolicyStatement, ServicePrincipal } from 'aws-cdk-lib/aws-iam';
import { BaseIam } from '../src/iam/iam-base-class';
import { Certificate, CertificateValidation } from 'aws-cdk-lib/aws-certificatemanager';
import { ARecord, HostedZone, RecordTarget } from 'aws-cdk-lib/aws-route53';

export class InfrastructureStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: InfrastructureStackProps) {
    super(scope, id, props);

    const { DEPLOY_ENVIRONMENT, HOSTED_ZONE_ID } = props;

    //#region Parameters

    // Context Variables
    const envContext = this.node.tryGetContext("env");
    const env = this.node.tryGetContext(envContext);

    // Get API Variables
    const apiDomain: string = env.api;
    const apistage: string = 'v1';

    // Get API certificate by ARN
    const certificate = Certificate.fromCertificateArn(this, 'Certificate', env.sslcertarn);

    // Log Info
    console.log(`Domain Configured - ${env.origin}`);
    console.log(`${DEPLOY_ENVIRONMENT} environment detected`);
    console.log(`API Stage: ${apistage}`);

    //#endregion

    //#region S3

    // Create Infrastructure Bucket
    const infrastructureBucket = new Bucket(
      this,
      'InfrastructureBucket', 
      {
        bucketName: `jayteewashington-${DEPLOY_ENVIRONMENT}-infrastructure-bucket`,
        removalPolicy: RemovalPolicy.DESTROY
      }
    );

    //#endregion

    //#region Simple Email Service

    // Create SES Lambda Role
    const emailLambdaRole = new BaseIam(this, 'jayteewashington-ses-role', {
      roleName: `${DEPLOY_ENVIRONMENT}-SesSenderRole`,
      assumedBy: new ServicePrincipal('lambda.amazonaws.com'),
      managedPolicyName: 'AmazonSESFullAccess',
      policyStatementActions: ['logs:CreateLogGroup', 'logs:CreateLogStream', 'logs:PutLogEvents']
    });

    //#endregion
    
    //#region Lambdas

    // reCAPTCHA secret key lives in SSM Parameter Store (SecureString), created outside CDK
    // so the secret never appears in code or CloudFormation templates
    const recaptchaSecretParam = `/jayteewashington/${DEPLOY_ENVIRONMENT}/recaptcha-secret`;
    emailLambdaRole.addToPrincipalPolicy(new PolicyStatement({
      actions: ['ssm:GetParameter'],
      resources: [`arn:aws:ssm:${this.region}:${this.account}:parameter${recaptchaSecretParam}`]
    }));

    // Define Lambda Functions
    const lambdafunction = new BaseLambda(this, `jayteewashington-email-lambda`, {
      entry: 'src/lambda/emailnotification.ts',
      name: `${DEPLOY_ENVIRONMENT}-jayteewashington-contact-email`,
      roles: emailLambdaRole,
      environment: {
        URLTO: env.email,
        ORIGIN: env.origin,
        RECAPTCHA_SECRET_PARAM: recaptchaSecretParam,
        RECAPTCHA_MIN_SCORE: '0.5'
      }
    });

    const testfunction = new BaseLambda(this, `jayteewashington-test-lambda`, {
      entry: 'src/lambda/test.ts',
      name: `${DEPLOY_ENVIRONMENT}-jayteewashington-test-message`
    });

    //#endregion

    //#region API Gateway

    // Define API Gateway
    const api = new RestApi(this, `jayteewashington-api-gateway`, {
      restApiName: `${DEPLOY_ENVIRONMENT}-jayteewashington-api-gateway`,
      description: `This service is used with an Angular Front-End to process data for the ${DEPLOY_ENVIRONMENT} environment`,
      endpointConfiguration: { types: [ EndpointType.REGIONAL ] },
      deployOptions: {
        stageName: DEPLOY_ENVIRONMENT,
        // A contact form needs very little capacity; cap it so bots can't flood the API
        throttlingRateLimit: 1,   // steady-state requests per second
        throttlingBurstLimit: 5   // max concurrent burst
      },
      /*defaultCorsPreflightOptions: {
        allowOrigins: [ env.origin ],
        allowMethods: ['GET', 'POST', 'OPTIONS'],
        allowHeaders: ['Content-Type', 
          'Authorization',
          'Accept',
          'X-Requested-With'
        ],
        allowCredentials: true,
      },*/
    });

    // Configure Custom Domain for API Gateway
    const apiDomainName = new DomainName(this, `${DEPLOY_ENVIRONMENT}-api-gateway-domain`, {
      domainName: apiDomain,
      certificate: certificate
    });

    // Associate the Custom domain that we created with new APIGateway using BasePathMapping:
    new BasePathMapping(this, `${DEPLOY_ENVIRONMENT}-api-gateway-mapping`, {
      domainName: apiDomainName,
      restApi: api
    });

    //#endregion

    //#region Construct Integration and API Resources

    // Define Lambda Integration
    const contactEmailIntegration = new LambdaIntegration(lambdafunction);
    const testEmailIntegration = new LambdaIntegration(testfunction);

    const versionStage = api.root.addResource(apistage);
    versionStage.addResource('email').addMethod('POST', contactEmailIntegration);
    versionStage.addResource('test').addMethod('GET', testEmailIntegration);

    //#endregion

    //#region Admin sign-in (Cognito)

    // Switched on per environment in cdk.json ("adminSignIn": true), so it can be tried on dev first
    if (env.adminSignIn) {
      // Origins the admin pages run on: the site itself, plus the local Angular server on dev
      const adminOrigins: string[] = [ env.origin, ...(DEPLOY_ENVIRONMENT === 'dev' ? [ 'http://localhost:4200' ] : []) ];

      // The admin accounts. Nobody can sign up: accounts are created by hand in the Cognito console.
      // Every sign-in needs a code from an authenticator app as well as the password.
      const adminUserPool = new UserPool(this, 'AdminUserPool', {
        userPoolName: `${DEPLOY_ENVIRONMENT}-jayteewashington-admins`,
        selfSignUpEnabled: false,
        signInAliases: { email: true },
        standardAttributes: { email: { required: true, mutable: true } },
        mfa: Mfa.REQUIRED,
        mfaSecondFactor: { sms: false, otp: true },
        passwordPolicy: { minLength: 12, requireLowercase: true, requireUppercase: true, requireDigits: true, requireSymbols: false },
        accountRecovery: AccountRecovery.EMAIL_ONLY,
        // Keep the accounts if the stack is ever deleted or the pool replaced by mistake
        removalPolicy: RemovalPolicy.RETAIN,
        deletionProtection: true
      });

      // Only members of this group can use admin endpoints (checked in each admin Lambda)
      new CfnUserPoolGroup(this, 'AdminsGroup', {
        userPoolId: adminUserPool.userPoolId,
        groupName: 'admins',
        description: 'Can use the admin area of jayteewashington.com'
      });

      // Cognito's hosted sign-in page, e.g. https://dev-jayteewashington.auth.us-east-1.amazoncognito.com
      const adminDomain = adminUserPool.addDomain('AdminSignInDomain', {
        cognitoDomain: { domainPrefix: `${DEPLOY_ENVIRONMENT}-jayteewashington` }
      });

      // The Angular site signs in with the authorization code flow and PKCE (no client secret,
      // since a browser app can't keep one). Cognito returns to the home page, which finishes the
      // sign-in and moves on to the admin area.
      const adminClient = adminUserPool.addClient('AdminWebClient', {
        userPoolClientName: `${DEPLOY_ENVIRONMENT}-jayteewashington-admin-web`,
        generateSecret: false,
        supportedIdentityProviders: [ UserPoolClientIdentityProvider.COGNITO ],
        oAuth: {
          flows: { authorizationCodeGrant: true },
          scopes: [ OAuthScope.OPENID, OAuthScope.EMAIL, OAuthScope.PROFILE ],
          callbackUrls: adminOrigins.map(origin => `${origin}/`),
          logoutUrls: adminOrigins.map(origin => `${origin}/`)
        },
        preventUserExistenceErrors: true,
        idTokenValidity: Duration.hours(1),
        accessTokenValidity: Duration.hours(1),
        refreshTokenValidity: Duration.days(1)
      });

      // Checks the sign-in token on admin endpoints before any code runs
      const adminAuthorizer = new CognitoUserPoolsAuthorizer(this, 'AdminAuthorizer', {
        authorizerName: `${DEPLOY_ENVIRONMENT}-jayteewashington-admin-authorizer`,
        cognitoUserPools: [ adminUserPool ]
      });

      const adminMeFunction = new BaseLambda(this, 'jayteewashington-admin-me-lambda', {
        entry: 'src/lambda/adminme.ts',
        name: `${DEPLOY_ENVIRONMENT}-jayteewashington-admin-me`,
        environment: { ALLOWED_ORIGINS: adminOrigins.join(',') }
      });

      // /v1/admin/...: every method here requires a signed-in admin. The browser sends an
      // Authorization header, so it asks first with an OPTIONS request (CORS preflight).
      const adminResource = versionStage.addResource('admin', {
        defaultCorsPreflightOptions: {
          allowOrigins: adminOrigins,
          allowMethods: [ 'GET', 'POST', 'PUT', 'DELETE', 'OPTIONS' ],
          allowHeaders: [ 'Authorization', 'Content-Type' ]
        },
        defaultMethodOptions: {
          authorizationType: AuthorizationType.COGNITO,
          authorizer: adminAuthorizer
        }
      });
      adminResource.addResource('me').addMethod('GET', new LambdaIntegration(adminMeFunction));

      // When the authorizer rejects a request (e.g. an expired sign-in), add CORS headers so the
      // site can read the 401 and send you to sign in again, instead of seeing a CORS error
      api.addGatewayResponse('AdminUnauthorized', {
        type: ResponseType.UNAUTHORIZED,
        responseHeaders: { 'Access-Control-Allow-Origin': `'${env.origin}'` }
      });

      // Values the Angular environment files need
      new CfnOutput(this, 'AdminUserPoolId', { value: adminUserPool.userPoolId });
      new CfnOutput(this, 'AdminClientId', { value: adminClient.userPoolClientId });
      new CfnOutput(this, 'AdminSignInUrl', { value: adminDomain.baseUrl() });
    }

    //#endregion
  }
}
